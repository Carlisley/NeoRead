package neoread

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Re-exec the test binary as a full-duplex ACP peer (including on Windows).
func TestAgyPeer(t *testing.T) {
	args := os.Args
	if len(args) < 4 || args[len(args)-3] != "--agy-peer" {
		return
	}
	mode, marker := args[len(args)-2], args[len(args)-1]
	scan := bufio.NewScanner(os.Stdin)
	out := json.NewEncoder(os.Stdout)
	send := func(v map[string]any) {
		v["jsonrpc"] = "2.0"
		if out.Encode(v) != nil {
			os.Exit(3)
		}
	}
	read := func() map[string]any {
		var v map[string]any
		if !scan.Scan() || json.Unmarshal(scan.Bytes(), &v) != nil {
			os.Exit(4)
		}
		return v
	}
	request := func(method string) (any, map[string]any) {
		v := read()
		if v["method"] != method {
			os.Exit(5)
		}
		return v["id"], v["params"].(map[string]any)
	}
	result := func(id, v any) { send(map[string]any{"id": id, "result": v}) }
	update := func(kind, text string) {
		send(map[string]any{"method": "session/update", "params": map[string]any{"sessionId": "test", "update": map[string]any{"sessionUpdate": kind, "content": map[string]string{"type": "text", "text": text}}}})
	}
	id, p := request("initialize")
	if len(p["clientCapabilities"].(map[string]any)) != 0 || os.Getenv("NEOREAD_TOKEN") != "" {
		os.Exit(6)
	}
	if mode == "invalid" {
		fmt.Println("not JSON")
		os.Exit(0)
	}
	result(id, map[string]any{"protocolVersion": 1, "agentCapabilities": map[string]any{"promptCapabilities": map[string]any{"image": mode != "no-image"}, "_meta": map[string]any{"antigravity": map[string]any{"systemPrompt": map[string]bool{"append": true}}}}})
	id, p = request("session/new")
	cwd, _ := os.Getwd()
	entries, _ := os.ReadDir(cwd)
	if p["cwd"] != cwd || len(entries) > 0 || len(p["mcpServers"].([]any)) != 0 || !strings.Contains(jsonText(p["_meta"]), "test instructions") {
		os.Exit(7)
	}
	if mode == "auth" {
		send(map[string]any{"id": id, "error": map[string]any{"code": -32000, "message": "Authentication required"}})
		os.Exit(0)
	}
	result(id, map[string]any{"sessionId": "test", "models": map[string]any{"currentModelId": "model-high", "availableModels": []any{map[string]string{"modelId": "model-high"}, map[string]string{"modelId": "model-low"}}}, "configOptions": []any{map[string]any{"id": "model", "currentValue": "model", "options": []any{map[string]string{"value": "model", "name": "Model"}}}}})
	id, p = request("session/set_model")
	if p["modelId"] != "model-low" {
		os.Exit(8)
	}
	result(id, map[string]any{})
	id, p = request("session/prompt")
	parts := p["prompt"].([]any)
	if len(parts) != 2 || parts[0].(map[string]any)["text"] != "question" || parts[1].(map[string]any)["data"] != "UE5H" || parts[1].(map[string]any)["mimeType"] != "image/png" {
		os.Exit(9)
	}
	send(map[string]any{"method": "session/request_permission", "id": "p", "params": map[string]any{}})
	r := read()
	if r["id"] != "p" || jsonText(r["result"]) != "{\"outcome\":{\"outcome\":\"cancelled\"}}" {
		os.Exit(10)
	}
	send(map[string]any{"method": "fs/read_text_file", "id": 7, "params": map[string]any{}})
	if read()["error"].(map[string]any)["code"] != float64(-32601) {
		os.Exit(11)
	}
	update("agent_thought_chunk", "think")
	update("agent_message_chunk", "one")
	switch mode {
	case "exit":
		os.Exit(1)
	case "cancel":
		_, p = request("session/cancel")
		if p["sessionId"] != "test" {
			os.Exit(12)
		}
		_ = os.WriteFile(marker, []byte("cancelled"), 0600)
		time.Sleep(4 * time.Second)
	case "truncated":
		result(id, map[string]string{"stopReason": "max_tokens"})
	default:
		update("agent_message_chunk", " two")
		result(id, map[string]string{"stopReason": "end_turn"})
	}
	os.Exit(0)
}

func TestAgyACP(t *testing.T) {
	t.Setenv("NEOREAD_TOKEN", "never-forward-this")
	for _, mode := range []string{"success", "auth", "invalid", "exit", "no-image", "cancel", "truncated"} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			marker := filepath.Join(root, "cancelled")
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			defer cancel()
			var result GenerateResult
			var text, reason strings.Builder
			a := agyACPAdapter{root: root, config: AIConfig{VisionEfforts: map[string]map[string]string{agyProviderID: {"": "low"}}}}
			err := withAgySession(ctx, root, "test instructions", func(context.Context) *exec.Cmd {
				return exec.Command(os.Args[0], "-test.run=^TestAgyPeer$", "--", "--agy-peer", mode, marker)
			}, func(c *agyClient) error {
				var err error
				result, err = a.prompt(c, AIInput{Prompt: "question", Image: []byte("PNG")}, func(e ProviderEvent) error {
					text.WriteString(e.Text)
					reason.WriteString(e.Reasoning)
					if mode == "cancel" && e.Text != "" {
						cancel()
					}
					return nil
				})
				return err
			})
			if mode == "success" {
				if err != nil || result.Text != "one two" || result.FinishReason != "stop" || result.Text != text.String() || reason.String() != "think" {
					t.Fatalf("result %+v, %q %q, %v", result, text.String(), reason.String(), err)
				}
			} else {
				want := map[string]ErrorKind{"auth": ErrorAuthentication, "invalid": ErrorProtocol, "exit": ErrorNetwork, "no-image": ErrorCapability, "cancel": ErrorCanceled, "truncated": ErrorLimit}
				if err == nil || errorKind(err) != want[mode] || result.Text != "" {
					t.Fatalf("unexpected completion: %+v %v", result, err)
				}
				if mode == "cancel" {
					if _, err := os.Stat(marker); err != nil {
						t.Fatal("cancel notification not delivered")
					}
				}
			}
			entries, err := os.ReadDir(filepath.Join(root, "ai-work"))
			if err != nil || len(entries) != 0 {
				t.Fatal("workspace not released")
			}
		})
	}
}

func TestAgyUnfinishedBatchDoesNotSaveRows(t *testing.T) {
	s, _, m := translationFixture(t)
	doc, err := s.Store.Document("doc")
	if err != nil {
		t.Fatal(err)
	}
	batch := translationBatch{Paragraphs: m.translationParagraphs()}
	adapter := adapterFunc(func(_ context.Context, _ GenerateRequest, emit func(ProviderEvent) error) (GenerateResult, error) {
		if err := emit(ProviderEvent{Text: translationParagraphLine(batch.Paragraphs[0])}); err != nil {
			t.Fatal(err)
		}
		return GenerateResult{}, generationError(ErrorNetwork, "interrupted")
	})
	service := &GenerationService{primary: agyProviderID, connections: map[string]generationConnection{agyProviderID: {adapter, true, true, true}}}
	attempt, err := s.translationAttempt(t.Context(), doc, m, batch, service, func() { t.Error("saved before end_turn") })
	if err != nil || attempt.err == nil || len(attempt.decoder.invalid) > 0 || attempt.decoder.malformed != 0 || len(attempt.decoder.completed) > 0 {
		t.Fatalf("unexpected completion: %+v, %v", attempt, err)
	}
}

func TestAgyStatusIsolatedInUnitTests(t *testing.T) {
	if os.Getenv("NEOREAD_TEST_AGY") == "1" {
		t.Skip("live agy enabled")
	}
	s := NewServer(&Store{Root: t.TempDir()}, "token", "")
	start := time.Now()
	p := s.agyStatus(t.Context(), false, true)
	if p.ID != agyProviderID || p.Installed || p.Authenticated {
		t.Fatalf("unexpected status: %+v", p)
	}
	if time.Since(start) > time.Second {
		t.Fatalf("agyStatus unexpectedly slow: %v", time.Since(start))
	}
}
