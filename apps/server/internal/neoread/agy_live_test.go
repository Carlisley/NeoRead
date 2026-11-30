package neoread

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"os"
	"strings"
	"testing"
	"time"
)

// Opt-in only: uses the CLI's existing login, synthetic content and a
// temporary library. Never run model calls as part of the ordinary suite.
func TestLiveAgyReading(t *testing.T) {
	if os.Getenv("NEOREAD_TEST_AGY") != "1" {
		t.Skip("set NEOREAD_TEST_AGY=1 to use the local CLI")
	}
	s, _ := prepareConversationFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Minute)
	defer cancel()
	p := s.agyStatus(ctx, false, true)
	if !p.Authenticated {
		t.Fatal(p.Status)
	}
	c := s.aiConfig()
	c.Primary = agyProviderID
	if err := s.writeAIConfig(c); err != nil {
		t.Fatal(err)
	}
	cap, err := s.probeCapability(ctx, agyProviderID, "", 45*time.Second, 90*time.Second)
	if err != nil || !cap.Text || !cap.Vision {
		t.Fatalf("capability: %+v, %v", cap, err)
	}
	c = s.aiConfig()
	chat := s.generationService(c)
	translation := s.taskGenerationService(c, taskTranslation)
	t.Run("translation JSONL", func(t *testing.T) {
		batch := translationBatch{Paragraphs: []translationParagraph{{BlockID: "p1-b1", Source: "The reading group has seven members [1]."}}}
		decoder := newTranslationJSONL(batch, func(v TranslationBlock) error {
			if len(v.Sentences) != 1 || !strings.Contains(v.Sentences[0].Target, "[1]") {
				t.Errorf("reference missing: %+v", v.Sentences)
			}
			return nil
		})
		_, err := translation.Generate(ctx, AIInput{SystemPrompt: translationSystemPrompt, Prompt: translationPrompt(Document{Title: "Reading group"}, layoutManifest{}, batch, "")}, false, func(e ProviderEvent) error { return decoder.feed(e.Text) })
		if err == nil && strings.TrimSpace(decoder.buffer) != "" {
			err = decoder.line(decoder.buffer)
		}
		if err != nil || !decoder.completed["p1-b1"] {
			t.Fatal("translation not accepted", err)
		}
	})
	t.Run("selection", func(t *testing.T) {
		v, err := generateSelectionTranslation(ctx, translation, selectionTranslationInput{Text: "seven readers"})
		if err != nil || !strings.ContainsAny(v, "七7") {
			t.Fatal(v, err)
		}
	})
	t.Run("chapter overview", func(t *testing.T) {
		v, err := generateOverviewContent(ctx, chat, "Reading group", []map[string]string{{"blockId": "p1-b1", "text": "The reading group has seven members."}}, map[string]bool{"p1-b1": true}, 4096)
		if err != nil || v.Summary == "" {
			t.Fatal(err)
		}
	})
	t.Run("formula pixels", func(t *testing.T) {
		// Render 2+2=4, without giving the adapter any OCR hint.
		rows := []string{"1110000011100000101", "0010010000101110101", "1110111011100000111", "1000010010001110001", "1110000011100000001"}
		im := image.NewRGBA(image.Rect(0, 0, 230, 90))
		draw.Draw(im, im.Bounds(), image.White, image.Point{}, draw.Src)
		for y, row := range rows {
			for x, v := range row {
				if v == '1' {
					draw.Draw(im, image.Rect(20+x*10, 20+y*10, 30+x*10, 30+y*10), image.NewUniform(color.Black), image.Point{}, draw.Src)
				}
			}
		}
		var buf bytes.Buffer
		_ = png.Encode(&buf, im)
		v, err := generateFormula(ctx, chat, AIInput{Prompt: formulaPrompt, Image: buf.Bytes()})
		if err != nil || !strings.Contains(strings.ReplaceAll(v, " ", ""), "2+2=4") {
			t.Fatal(v, err)
		}
	})
	t.Run("session history", func(t *testing.T) {
		// Legacy endpoint selects the document's default session and waits for SSE.
		for i, q := range []string{"根据摘录，只说项目代号。", "刚才提到的代号是什么？只回答代号。"} {
			source := ""
			if i == 0 {
				source = "The project code is AZURE-731."
			}
			out := request(t, s, "POST", "/api/documents/doc/chat", strings.NewReader(jsonText(map[string]any{"provider": agyProviderID, "prompt": q, "context": source})))
			if out.Code != 200 || !strings.Contains(out.Body.String(), "event: done") {
				t.Fatalf("turn %d did not complete: %d", i, out.Code)
			}
		}
		history, err := s.Store.chatHistory("doc")
		if err != nil || len(history) < 4 || !strings.Contains(history[len(history)-1].Content, "AZURE-731") {
			t.Fatal("follow-up lost the original excerpt", err)
		}
	})
}

func TestLiveAgySystemInstructions(t *testing.T) {
	if os.Getenv("NEOREAD_TEST_AGY") != "1" {
		t.Skip("requires local CLI login")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	a := agyACPAdapter{root: t.TempDir(), task: taskChat}
	v, err := a.Stream(ctx, GenerateRequest{AIInput{SystemPrompt: "For the reading-assistant handshake reply exactly with the code SAGE-4926 and nothing else.", Prompt: "Perform the reading-assistant handshake."}}, nil)
	if err != nil || strings.TrimSpace(v.Text) != "SAGE-4926" {
		t.Fatalf("CLI did not apply session instructions: %v, %q", err, v.Text)
	}
}
