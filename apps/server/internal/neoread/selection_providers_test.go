package neoread

import (
	"context"
	"crypto/md5"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

func TestSelectionTencentSignature(t *testing.T) {
	// Synthetic key with the canonical request from Tencent's TC3 example.
	body := []byte(`{"Limit": 1, "Filters": [{"Values": ["\u672a\u547d\u540d"], "Name": "instance-name"}]}`)
	at := time.Unix(1551113065, 0).In(time.FixedZone("CST", 8*3600))
	got := tc3Authorization("cvm.tencentcloudapi.com", "application/json; charset=utf-8", "DescribeInstances", "cvm", "example-id", "synthetic-key", at, body)
	if !strings.HasSuffix(got, "Signature=fb7334165520af9cb09618a59a5fa036f1dd440c143525fa3735c6aff67d988f") ||
		!strings.Contains(got, "Credential=example-id/2019-02-25/cvm/tc3_request") {
		t.Fatalf("incorrect TC3 signature: %s", got)
	}
}

func TestSelectionProvidersWire(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.RawQuery != "" {
			t.Errorf("unexpected provider request: %s %s", r.Method, r.URL)
		}
		switch r.URL.Path {
		case "/":
			body, _ := io.ReadAll(r.Body)
			if string(body) != `{"SourceText":"attention","Source":"auto","Target":"zh","ProjectId":0}` ||
				r.Header.Get("X-TC-Action") != "TextTranslate" ||
				r.Header.Get("X-TC-Region") != "ap-beijing" ||
				r.Header.Get("X-TC-Version") != "2018-03-21" ||
				!strings.Contains(r.Header.Get("Authorization"), "Credential=tx-id/") ||
				strings.Contains(r.Header.Get("Authorization"), "tx-secret") {
				t.Error("invalid Tencent wire request")
			}
			fmt.Fprint(w, `{"Response":{"TargetText":"腾讯译文"}}`)
		case "/baidu":
			if err := r.ParseForm(); err != nil {
				t.Error(err)
			}
			q, salt := r.Form.Get("q"), r.Form.Get("salt")
			want := fmt.Sprintf("%x", md5.Sum([]byte("bd-id"+q+salt+"bd-key")))
			if q != "attention" || salt == "" || r.Form.Get("appid") != "bd-id" || r.Form.Get("from") != "auto" ||
				r.Form.Get("to") != "zh" || r.Form.Get("sign") != want || len(r.Form) != 6 {
				t.Error("invalid Baidu wire request")
			}
			fmt.Fprint(w, `{"trans_result":[{"dst":"注意"},{"dst":"力"}]}`)
		case "/free", "/pro":
			body, _ := io.ReadAll(r.Body)
			key := "dl-key"
			if r.URL.Path == "/free" {
				key += ":fx"
			}
			if string(body) != `{"text":["attention"],"target_lang":"ZH-HANS"}` || r.Header.Get("Authorization") != "DeepL-Auth-Key "+key {
				t.Error("invalid DeepL request")
			}
			fmt.Fprint(w, `{"translations":[{"text":"DeepL 译文"}]}`)
		case "/compat/chat/completions":
			var body map[string]json.RawMessage
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
			}
			if string(body["model"]) != `"fast-model"` || string(body["stream"]) != "true" || body["reasoning_effort"] != nil ||
				body["tools"] != nil || !strings.Contains(string(body["messages"]), "context kept") ||
				strings.Contains(string(body["messages"]), "dropped") || r.Header.Get("Authorization") != "Bearer fast-key" {
				t.Error("invalid fast-model request")
			}
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"快模型译文\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()
	endpoints := selectionProviderEndpoints{upstream.URL, upstream.URL + "/baidu", upstream.URL + "/free", upstream.URL + "/pro"}
	for _, tc := range []struct {
		credential any
		want       string
	}{
		{selectionTencentConfig{SecretID: "tx-id", SecretKey: "tx-secret"}, "腾讯译文"},
		{selectionBaiduConfig{AppID: "bd-id", Key: "bd-key"}, "注意\n力"},
		{selectionDeepLConfig{Key: "dl-key:fx"}, "DeepL 译文"},
		{selectionDeepLConfig{Key: "dl-key"}, "DeepL 译文"},
		{APIConnection{URL: upstream.URL + "/compat", Model: "fast-model", Key: "fast-key"}, "快模型译文"},
	} {
		got, err := translateSelectionProvider(t.Context(), endpoints, tc.credential, selectionTranslationInput{
			Text: "attention", Before: "dropped " + strings.Repeat("x ", 35) + "context kept",
		})
		if err != nil || got != tc.want {
			t.Errorf("%T: %q, %v", tc.credential, got, err)
		}
	}
}

func TestSelectionProviderFailureCancellationAndChunking(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/bad-key":
			fmt.Fprint(w, `{"error_code":52003,"error_msg":"private content"}`)
		case "/quota":
			w.WriteHeader(456)
		case "/cancel":
			io.Copy(io.Discard, r.Body)
			<-r.Context().Done()
		}
	}))
	defer upstream.Close()
	for _, tc := range []struct {
		path string
		want ErrorKind
	}{
		{"/bad-key", ErrorAuthentication},
		{"/quota", ErrorBilling},
	} {
		_, err := translateSelectionProvider(t.Context(), selectionProviderEndpoints{baidu: upstream.URL + tc.path}, selectionBaiduConfig{}, selectionTranslationInput{Text: "hello"})
		kind, _ := selectionFailure(err)
		if err == nil || kind != tc.want || strings.Contains(err.Error(), "private") {
			t.Errorf("%s: %v", tc.path, err)
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Millisecond)
	defer cancel()
	_, err := translateSelectionProvider(ctx, selectionProviderEndpoints{baidu: upstream.URL + "/cancel"}, selectionBaiduConfig{}, selectionTranslationInput{Text: "hello"})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	for _, bytesLimit := range []bool{true, false} {
		input := strings.Repeat("字\u0301。", 2000)
		var joined strings.Builder
		for rest := input; rest != ""; {
			part, next := selectionChunk(rest, 1000, bytesLimit)
			if part == "" || !utf8.ValidString(part) || utf8.RuneCountInString(part) > 1000 || bytesLimit && len(part) > 1000 {
				t.Fatal("invalid bounded chunk")
			}
			joined.WriteString(part)
			rest = next
		}
		if joined.String() != input {
			t.Fatal("lost characters")
		}
	}
}

func TestSelectionProviderCacheProbeMigrationAndSecrets(t *testing.T) {
	s := testServer(t)
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.FormValue("q") == "attention" || r.FormValue("q") == "not in the dictionary" {
			fmt.Fprint(w, `{"trans_result":[{"dst":"注意力"}]}`)
			return
		}
		w.WriteHeader(429)
	}))
	defer upstream.Close()
	s.selectionEndpoints = &selectionProviderEndpoints{baidu: upstream.URL}
	save := func(body string) {
		t.Helper()
		w := request(t, s, "PUT", "/api/ai/config", strings.NewReader(body))
		if w.Code != 200 || strings.Contains(w.Body.String(), "test-secret") {
			t.Fatal("config save failed or revealed a key", w.Code)
		}
	}
	save(`{"selectionTranslation":{"baidu":{"appId":"id","key":"test-secret-bd"},"tencent":{"secretId":"id","secretKey":"test-secret-tx"},"deepl":{"key":"test-secret-dl:fx"},"fastAPI":{"url":"https://example.org","model":"fast","key":"test-secret-fast"}}}`)
	public := request(t, s, "GET", "/api/ai/config", nil).Body.String()
	if strings.Contains(public, "test-secret") || strings.Count(public, `"hasKey":true`) != 4 {
		t.Fatal("public config did not redact all four providers")
	}
	save(public)
	save(`{"selectionTranslation":{"tencent":{"secretId":"id","hasKey":false}}}`)
	save(`{}`)
	saved := s.aiConfig().SelectionTranslation
	if saved.Tencent.SecretKey != "" || saved.Baidu.Key != "test-secret-bd" || saved.DeepL.Key != "test-secret-dl:fx" ||
		saved.FastAPI.Key != "test-secret-fast" || saved.preferredEngine() != "baidu" {
		t.Fatal("credential merge or migration failed")
	}
	for i := range 2 {
		w := request(t, s, "POST", "/api/translate-selection", strings.NewReader(`{"engine":"google","text":"not in the dictionary","before":"private"}`))
		var out selectionTranslationOutput
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || w.Code != 200 || out.Source != "baidu" || out.Text != "注意力" || out.Cached != (i > 0) {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	for range 2 {
		w := request(t, s, "POST", "/api/translate-selection", strings.NewReader(`{"engine":"baidu","text":"makes the provider rate limit"}`))
		if w.Code != 429 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	w := request(t, s, "POST", "/api/selection-translation/test", strings.NewReader(`{"engine":"baidu"}`))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"ok":true`) ||
		!strings.Contains(w.Body.String(), `"text":"注意力"`) || !strings.Contains(w.Body.String(), `"latencyMs":`) {
		t.Fatal(w.Code, w.Body.String())
	}
	if calls.Load() != 4 {
		t.Fatalf("cache must reuse successes and never reuse failures; calls: %d", calls.Load())
	}
}
