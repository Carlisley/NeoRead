package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

func TestSelectionTranslationBoundsAndCompletion(t *testing.T) {
	g := &GenerationService{primary: "codex", connections: map[string]generationConnection{}}
	g.connections["codex"] = generationConnection{VerifiedText: true, Adapter: adapterFunc(func(ctx context.Context, req GenerateRequest, emit func(ProviderEvent) error) (GenerateResult, error) {
		if !req.Input.SourceOnly || req.Input.Chat != nil {
			t.Fatal("selection translation must use an isolated source-only request")
		}
		var input selectionTranslationInput
		if err := json.Unmarshal([]byte(strings.SplitN(req.Input.Prompt, "资料：\n", 2)[1]), &input); err != nil {
			t.Fatal(err)
		}
		if input.Text != "selected" || len(strings.Fields(input.Before)) != 30 || len(strings.Fields(input.After)) != 30 || !strings.HasSuffix(input.Before, "nearest") || !strings.HasPrefix(input.After, "nearest") {
			t.Fatalf("unexpected context: %+v", input)
		}
		if err := emit(ProviderEvent{Text: "译文"}); err != nil {
			return GenerateResult{}, err
		}
		return GenerateResult{Text: "译文", FinishReason: "stop"}, nil
	})}
	text, err := generateSelectionTranslation(t.Context(), g, selectionTranslationInput{Text: "selected", Before: strings.Repeat("far ", 100) + "nearest", After: "nearest " + strings.Repeat("far ", 100)})
	if err != nil || text != "译文" {
		t.Fatalf("%q %v", text, err)
	}
}

func TestSelectionTranslationRejectsFailedPartialAndCancellation(t *testing.T) {
	for _, canceled := range []bool{false, true} {
		g := &GenerationService{primary: "codex", connections: map[string]generationConnection{}}
		g.connections["codex"] = generationConnection{VerifiedText: true, Adapter: adapterFunc(func(ctx context.Context, req GenerateRequest, emit func(ProviderEvent) error) (GenerateResult, error) {
			if canceled {
				<-ctx.Done()
				return GenerateResult{}, ctx.Err()
			}
			return GenerateResult{Text: "partial"}, errors.New("interrupted")
		})}
		ctx, cancel := context.WithCancel(t.Context())
		if canceled {
			cancel()
		}
		text, err := generateSelectionTranslation(ctx, g, selectionTranslationInput{Text: "selected"})
		cancel()
		if err == nil || text != "" {
			t.Fatalf("accepted failed result: %q %v", text, err)
		}
	}
}
func TestSelectionTranslationValidation(t *testing.T) {
	s := testServer(t)
	for _, body := range []string{`{"text":" "}`, `{"text":"` + strings.Repeat("a", 12001) + `"}`, `{"text":"hello","unexpected":true}`} {
		if w := request(t, s, "POST", "/api/translate-selection", strings.NewReader(body)); w.Code != 400 {
			t.Fatalf("status %d: %s", w.Code, w.Body.String())
		}
	}
	if got := nearbySelectionWords(strings.Repeat("中", 80), true); got != strings.Repeat("中", 30) {
		t.Fatal(got)
	}
}

func TestSelectionTranslationGoogleCacheAndDictionary(t *testing.T) {
	s := testServer(t)
	var calls atomic.Int32
	google := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		q := r.URL.Query()
		if r.Method != "GET" || r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" ||
			q.Get("q") != "attention" || q.Get("sl") != "auto" || q.Get("tl") != "zh-CN" ||
			!slices.Equal(q["dt"], []string{"t", "bd"}) || len(q) != 5 {
			t.Errorf("unexpected Google wire request: %v", q)
		}
		_, _ = io.WriteString(w, `[[["注意","attention"],["力",""]],[["noun",["注意","注意力","重视","在意","关注","关心","多余义项"]]],"en"]`)
	}))
	old := googleTranslateEndpoint
	googleTranslateEndpoint = google.URL
	t.Cleanup(func() { googleTranslateEndpoint = old; google.Close() })
	for i := 0; i < 2; i++ {
		w := request(t, s, "POST", "/api/translate-selection", strings.NewReader(`{"text":"attention","before":"secret nearby","after":"also not sent","engine":"google"}`))
		var out selectionTranslationOutput
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || w.Code != 200 ||
			out.Text != "注意力" || out.Source != "google" || out.Cached != (i != 0) ||
			len(out.Dict) != 1 || out.Dict[0].Pos != "noun" || len(out.Dict[0].Terms) != 6 {
			t.Fatalf("invalid Google result: %d %+v %v", w.Code, out, err)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("want one Google call, got %d", calls.Load())
	}
	// A legacy body and explicit AI must never fall through to an external Google request.
	for _, engine := range []string{"", "ai"} {
		body := jsonText(map[string]string{"text": "different", "engine": engine})
		_ = request(t, s, "POST", "/api/translate-selection", strings.NewReader(body))
	}
	if calls.Load() != 1 {
		t.Fatal("AI or legacy flow sent data to Google")
	}
}

func TestSelectionTranslationGoogleRateLimitAndCancel(t *testing.T) {
	s := testServer(t)
	var calls atomic.Int32
	google := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Query().Get("q") == "cancel" {
			<-r.Context().Done()
			return
		}
		w.WriteHeader(429)
	}))
	old := googleTranslateEndpoint
	googleTranslateEndpoint = google.URL
	t.Cleanup(func() { googleTranslateEndpoint = old; google.Close() })
	for range 2 {
		w := request(t, s, "POST", "/api/translate-selection", strings.NewReader(`{"text":"limit","engine":"google"}`))
		if w.Code != 429 || !strings.Contains(w.Body.String(), "过于频繁") {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	if calls.Load() != 2 {
		t.Fatal("cached a failure")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Millisecond)
	defer cancel()
	if _, err := translateGoogleSelection(ctx, "cancel"); !errors.Is(err, errGoogleNetwork) {
		t.Fatal(err)
	}
}

func TestSelectionTranslationGoogleChunkPreservesUnicode(t *testing.T) {
	input := strings.Repeat("字\u0301。", 2000)
	var joined strings.Builder
	for input != "" {
		first, remaining := googleSelectionChunk(input)
		if first == "" || !utf8.ValidString(first) || len(url.QueryEscape(first)) > 4500 {
			t.Fatal("invalid bounded Google chunk")
		}
		joined.WriteString(first)
		input = remaining
	}
	if joined.String() != strings.Repeat("字\u0301。", 2000) {
		t.Fatal("lost characters")
	}
}
