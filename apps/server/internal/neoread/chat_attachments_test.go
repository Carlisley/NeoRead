package neoread

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

const testChatUpload = "/api/documents/doc/chat-attachments"

func uploadChatFile(t *testing.T, s *Server, name string, data []byte) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	form := multipart.NewWriter(&buf)
	part, err := form.CreateFormFile("file", name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = part.Write(data); err != nil {
		t.Fatal(err)
	}
	if err = form.Close(); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("POST", "http://127.0.0.1:17840"+testChatUpload, &buf)
	r.Header.Set("Authorization", "Bearer "+s.Token)
	r.Header.Set("Content-Type", form.FormDataContentType())
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	return w
}

func requireChatUpload(t *testing.T, s *Server, name string, data []byte, kind string) ImageAttachment {
	t.Helper()
	w := uploadChatFile(t, s, name, data)
	var item ImageAttachment
	if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &item) != nil || item.Kind != kind || chatAttachmentKind(item.ID) != kind {
		t.Fatalf("upload %s: %d %s", name, w.Code, w.Body.String())
	}
	return item
}

func TestChatAttachmentImageLifecycleAndOwnership(t *testing.T) {
	s, _ := processingFixture(t)
	s.Token = "test-secret"
	if _, err := s.Store.DB.Exec("INSERT INTO documents(id,type,title,author,size,created_at,last_opened_at) VALUES('other','pdf','other','',1,?,?)", now(), now()); err != nil {
		t.Fatal(err)
	}
	var jpegData bytes.Buffer
	if err := jpeg.Encode(&jpegData, image.NewRGBA(image.Rect(0, 0, 3, 2)), nil); err != nil {
		t.Fatal(err)
	}
	a := requireChatUpload(t, s, `C:\private\plot.pdf`, jpegData.Bytes(), "image")
	b := requireChatUpload(t, s, "same.jpg", jpegData.Bytes(), "image")
	if a.Name != "plot.pdf" || a.MimeType != "image/jpeg" {
		t.Fatalf("expected a basename and sniffed JPEG: %+v", a)
	}
	w := request(t, s, "GET", testChatUpload+"/"+a.ID, nil)
	if w.Code != 200 || w.Header().Get("Content-Type") != "image/jpeg" || !bytes.Equal(w.Body.Bytes(), jpegData.Bytes()) {
		t.Fatal("original bytes unavailable", w.Code)
	}
	capPath := "/pub/" + s.Token + "/doc/neoread-chat-images/" + a.ID
	w = request(t, s, "GET", capPath, nil)
	if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), jpegData.Bytes()) {
		t.Fatal("image not available through the existing capability path", w.Code)
	}
	for _, method := range []string{"GET", "DELETE"} {
		if w = request(t, s, method, "/api/documents/other/chat-attachments/"+a.ID, nil); w.Code != 404 {
			t.Fatalf("foreign %s succeeded: %d", method, w.Code)
		}
	}
	if request(t, s, "GET", strings.Replace(capPath, s.Token, "bad-cap", 1), nil).Code != 403 {
		t.Fatal("resource accepted a bad capability")
	}
	doc, _ := s.Store.Document("doc")
	other := doc
	other.ID = "other"
	if _, _, _, _, _, err := s.chatAttachments(other, "", "", []string{a.ID}); !errors.Is(err, errMissingChatAttachment) {
		t.Fatal("send used foreign attachment", err)
	}
	got, data, _, _, _, err := s.chatAttachments(doc, "", "", []string{a.ID})
	if err != nil || len(got) != 1 || len(data) != 1 {
		t.Fatal("unable to load chat image", err)
	}
	if cfg, err := png.DecodeConfig(bytes.NewReader(data[0])); err != nil || cfg.Width != 3 || cfg.Height != 2 {
		t.Fatal("provider did not receive PNG with the original dimensions", err)
	}

	i, _ := s.Store.chatAttachment(doc.ID, a.ID)
	blob := filepath.Join(s.Store.Root, "attachments", i.hash)
	if request(t, s, "DELETE", testChatUpload+"/"+a.ID, nil).Code != 204 {
		t.Fatal("unable to delete attachment")
	}
	if _, err := os.Stat(blob); err != nil {
		t.Fatal("still-shared blob prematurely removed", err)
	}
	if _, err = s.Store.DB.Exec("UPDATE chat_attachments SET created_at=? WHERE id=?", time.Now().Add(-25*time.Hour).Format(time.RFC3339Nano), b.ID); err != nil {
		t.Fatal(err)
	}
	temp := filepath.Join(s.Store.Root, "attachments", ".chat-upload-unfinished")
	if err = os.WriteFile(temp, []byte("unfinished"), 0600); err != nil {
		t.Fatal(err)
	}
	s.Store.recoverAttachmentBlobs()
	for _, path := range []string{blob, temp} {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("orphan not removed", path, err)
		}
	}
}

func TestChatAttachmentBoundedTextAndPDF(t *testing.T) {
	s, _ := processingFixture(t)
	s.Token = "test-secret"
	chars := strings.Repeat("甲", maxChatTextChars+2)
	item := requireChatUpload(t, s, "note.tex", []byte("a\r\n"+chars), "text")
	w := request(t, s, "GET", testChatUpload+"/"+item.ID, nil)
	var preview chatAttachmentPreview
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &preview) != nil ||
		!item.Truncated || item.CharCount != maxChatTextChars || strings.Contains(preview.Text, "\r") || utf8.RuneCountInString(preview.Text) != maxChatTextChars {
		t.Fatalf("text not trimmed or normalized: status=%d item=%+v", w.Code, item)
	}
	extractor := extractChatPDF
	t.Cleanup(func() { extractChatPDF = extractor })
	extractChatPDF = func(_ context.Context, root, name string) (chatPDFText, error) {
		if filepath.Dir(name) != filepath.Join(root, "attachments") {
			t.Fatal("not a private staged file", name)
		}
		content, err := os.ReadFile(name)
		if err != nil {
			return chatPDFText{}, err
		}
		if bytes.Equal(content, []byte("%PDF-scanned")) {
			return chatPDFText{}, errChatPDFNoText
		}
		return chatPDFText{Text: "--- 第 1 页 ---\nPDF-FIXTURE", Pages: 70, ExtractedPages: 30, Truncated: true}, nil
	}
	pdf := requireChatUpload(t, s, "paper.pdf", []byte("%PDF-content"), "pdf")
	if pdf.Page != 70 || pdf.ExtractedPages != 30 || !pdf.Truncated {
		t.Fatalf("expected page counts and truncation: %+v", pdf)
	}
	for _, tc := range []struct {
		name   string
		data   []byte
		status int
		want   string
	}{
		{"broken.png", []byte("\x89PNG\r\n\x1a\n"), 422, "损坏"},
		{"scan.pdf", []byte("%PDF-scanned"), 422, "扫描件"},
		{"fake.pdf", []byte("not really a PDF"), 415, "不支持"},
		{"utf16.txt", []byte{0xff, 0xfe, 0x00}, 422, "UTF-8"},
		{"big.txt", bytes.Repeat([]byte{'x'}, maxChatTextBytes+1), 413, "512 KiB"},
	} {
		if w := uploadChatFile(t, s, tc.name, tc.data); w.Code != tc.status || !strings.Contains(w.Body.String(), tc.want) {
			t.Fatalf("%s: %d %s", tc.name, w.Code, w.Body.String())
		}
	}
	entries, err := os.ReadDir(filepath.Join(s.Store.Root, "attachments"))
	if err != nil || len(entries) != 0 {
		t.Fatalf("text, PDF or failed uploads left temp files: %v %v", entries, err)
	}
}

func TestChatAttachmentContextBudgetAndAtomicAdmission(t *testing.T) {
	s, _ := processingFixture(t)
	s.Token = "test-secret"
	var ids []string
	for i := range 4 {
		item := requireChatUpload(t, s, fmt.Sprintf("file-%d.txt", i), []byte(strings.Repeat("𠮷", 30_000)), "text")
		ids = append(ids, item.ID)
	}
	base := strings.Repeat("引", 3000)
	d, _ := s.Store.Document("doc")
	items, images, text, _, off, err := s.chatAttachments(d, "", base, ids)
	if err != nil || len(items) != 4 || len(images) != 0 || len(text) > chatContextBytes || !utf8.ValidString(text) ||
		!strings.HasPrefix(text, base) || strings.Count(text, "附件资料结束") != 4 || !items[0].Truncated {
		t.Fatalf("unexpected attached context: %d bytes, %d items, %v", len(text), len(items), err)
	}
	if _, _, _, _, _, err = s.chatAttachments(d, "", strings.Repeat("x", chatContextBytes), ids); err == nil {
		t.Fatal("accepted files with no budget")
	}
	if _, _, _, _, _, err = s.chatAttachments(d, "", "", append(ids, "cf-"+id())); err == nil {
		t.Fatal("accepted five text files")
	}
	if w := request(t, s, "DELETE", testChatUpload+"/"+ids[1], nil); w.Code != 204 {
		t.Fatal("failed to simulate racing draft deletion", w.Code)
	}
	m := Message{ID: id(), DocumentID: d.ID, Role: "user", Content: "Analyze", Context: text, Attachments: items, AttachmentContextStart: off}
	if err = s.Store.saveMessage(m); !errors.Is(err, errMissingChatAttachment) {
		t.Fatal("saved a message referencing a deleted attachment", err)
	}
	var bound int
	if err := s.Store.DB.QueryRow("SELECT bound FROM chat_attachments WHERE id=?", ids[0]).Scan(&bound); err != nil || bound != 0 {
		t.Fatal("failed admission left an attachment bound", bound, err)
	}
}

func TestChatAttachmentSessionRetryAndFollowUpWithTextOnlyModel(t *testing.T) {
	s, _ := processingFixture(t)
	s.Token = "test-secret"
	item := requireChatUpload(t, s, "question.md", []byte("The calibration key is FIG-4102."), "text")
	var calls atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/v1/models" {
			_, _ = io.WriteString(w, deepSeekModels)
			return
		}
		body, _ := io.ReadAll(r.Body)
		if !bytes.Contains(body, []byte("FIG-4102")) || bytes.Contains(body, []byte("image_url")) || bytes.Contains(body, []byte("library_status")) {
			t.Errorf("provider did not receive tool-free text attachment context: %s", body)
		}
		if calls.Add(1) == 1 {
			http.Error(w, "failed once", 400)
			return
		}
		writeAPIReply(w, "FIG-4102")
	}))
	defer api.Close()
	c := AIConfig{Primary: "api", API: APIConnection{URL: api.URL + "/v1", Key: "test-key"}, Models: map[string]string{"api": "plain"}}
	passModels(&c, map[string]bool{"plain": false})
	// This fixture exercises a model that passed text but not tool use.
	key := apiCapabilityKey("plain")
	cap := c.Capabilities[key]
	cap.Tools = "failed"
	cap.ToolSchemaVersion = documentToolSchemaVersion
	c.Capabilities[key] = cap
	if err := s.writeAIConfig(c); err != nil {
		t.Fatal(err)
	}
	sessionID, err := s.Store.ensureDefaultChatSession("doc", "api")
	if err != nil {
		t.Fatal(err)
	}
	send := func(q, source, id string, attachments []string) *httptest.ResponseRecorder {
		return request(t, s, "POST", "/api/documents/doc/chat",
			strings.NewReader(jsonText(map[string]any{"provider": "api", "prompt": q, "context": source, "attachments": attachments, "userMessageId": id})))
	}
	msgID := id()
	failed := send("What is the key?", "selected source", msgID, []string{item.ID})
	history, err := s.Store.chatHistory("doc", sessionID)
	if err != nil || len(history) != 1 || strings.Count(history[0].Context, "FIG-4102") != 1 {
		t.Fatalf("failed turn should keep one enriched user message: %+v %v; response %d %s", history, err, failed.Code, failed.Body)
	}
	if request(t, s, "DELETE", testChatUpload+"/"+item.ID, nil).Code != 409 {
		t.Fatal("binding should protect the attachment from draft removal")
	}
	retry := send("What is the key?", history[0].Context, msgID, []string{item.ID})
	if retry.Code != 200 || !strings.Contains(retry.Body.String(), "event: done") {
		t.Fatalf("retry after reload: %d %s", retry.Code, retry.Body.String())
	}
	followUp := send("Repeat the exact key.", "", id(), nil)
	if followUp.Code != 200 || !strings.Contains(followUp.Body.String(), "event: done") {
		t.Fatalf("follow-up: %d %s", followUp.Code, followUp.Body.String())
	}
	if calls.Load() != 3 || request(t, s, "GET", testChatUpload+"/"+item.ID, nil).Code != 200 {
		t.Fatal("attachment could not be reopened", calls.Load())
	}
	if w := request(t, s, "DELETE", "/api/documents/doc/chat-sessions/"+sessionID, nil); w.Code != 200 {
		t.Fatalf("cannot delete chat session: %d %s", w.Code, w.Body.String())
	}
	if request(t, s, "GET", testChatUpload+"/"+item.ID, nil).Code != 404 {
		t.Fatal("attachment leaked after removing its last reference")
	}
}

func TestChatAttachmentExtensionlessPlainText(t *testing.T) {
	s, _ := processingFixture(t)
	s.Token = "test-secret"
	// multipart.CreateFormFile sends application/octet-stream, matching Windows
	// browsers for extensionless files like README or Makefile.
	readme := requireChatUpload(t, s, "README", []byte("NeoRead notes\nline 2\n"), "text")
	if readme.Name != "README" || readme.CharCount == 0 {
		t.Fatalf("unexpected extensionless text upload: %+v", readme)
	}
	if w := uploadChatFile(t, s, "README", []byte("binary\x00data")); w.Code != 415 && w.Code != 422 {
		t.Fatalf("binary extensionless file must be rejected: %d %s", w.Code, w.Body.String())
	}
}

func TestChatAttachmentRealPDF(t *testing.T) {
	if os.Getenv("NEOREAD_TEST_CHAT_PDF") != "1" {
		t.Skip("set NEOREAD_TEST_CHAT_PDF=1 with the built corpus worker")
	}
	s, _ := processingFixture(t)
	s.Token = "test-secret"
	data, err := examplePaper.ReadFile("example-paper/paper.pdf")
	if err != nil {
		t.Fatal(err)
	}
	pdf := requireChatUpload(t, s, "transformer.pdf", data, "pdf")
	w := request(t, s, "GET", testChatUpload+"/"+pdf.ID, nil)
	var preview chatAttachmentPreview
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &preview) != nil || !strings.Contains(preview.Text, "Attention Is All You Need") || pdf.Page < 5 {
		t.Fatalf("real PDF text unavailable: %d, %+v", w.Code, pdf)
	}
}

// Opt-in: uses only the synthetic probe image and text with the signed-in CLI.
func TestChatAttachmentLiveAgy(t *testing.T) {
	if os.Getenv("NEOREAD_TEST_AGY") != "1" {
		t.Skip("requires local CLI login")
	}
	s, _ := processingFixture(t)
	s.Token = "test-secret"
	config := AIConfig{Primary: agyProviderID, Capabilities: map[string]Capability{}}
	config.Capabilities[agyProviderID] = Capability{Text: true, Vision: true, Fingerprint: configPrint(config, agyProviderID)}
	if err := s.writeAIConfig(config); err != nil {
		t.Fatal(err)
	}
	img, colors, err := visionProbe()
	if err != nil {
		t.Fatal(err)
	}
	pic := requireChatUpload(t, s, "color-grid.png", img, "image")
	note := requireChatUpload(t, s, "calibration.txt", []byte("The study's calibration code is SAGE-3175."), "text")
	for index, turn := range []struct {
		prompt string
		ids    []string
		want   string
	}{
		{"Reply with the English name of the leftmost colored tile in the image, not the white background. Do not mention the text attachment.", []string{pic.ID, note.ID}, strings.ToLower(strings.Fields(colors)[0])},
		{"What is the calibration code in the text file attached on the previous turn? Reply only with the code.", nil, "sage-3175"},
	} {
		w := request(t, s, "POST", "/api/documents/doc/chat", strings.NewReader(jsonText(map[string]any{
			"provider": agyProviderID, "prompt": turn.prompt, "context": "", "attachments": turn.ids,
		})))
		if w.Code != 200 || !strings.Contains(w.Body.String(), "event: done") {
			t.Fatalf("turn %d did not complete: %d %s", index, w.Code, w.Body)
		}
		history, err := s.Store.chatHistory("doc")
		if err != nil || len(history) != 2*(index+1) || !strings.Contains(strings.ToLower(history[len(history)-1].Content), turn.want) {
			t.Fatalf("turn %d did not use the attachment as expected: %+v %v", index, history, err)
		}
	}
}
