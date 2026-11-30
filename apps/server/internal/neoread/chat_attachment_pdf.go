package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"neoread.local/server/internal/runtimeenv"
)

type chatPDFText struct {
	Text                  string
	Pages, ExtractedPages int
	Truncated             bool
}

var (
	extractChatPDF   = extractUploadedPDFText
	errChatPDFNoText = errors.New("no extractable text")
	errChatPDFWorker = errors.New("PDF worker unavailable")
)

func extractUploadedPDFText(ctx context.Context, root, input string) (chatPDFText, error) {
	node, worker := os.Getenv("NEOREAD_NODE"), corpusProcessor()
	if node == "" || worker == "" {
		return chatPDFText{}, errChatPDFWorker
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	work, err := os.MkdirTemp(filepath.Join(root, "ai-work"), "chat-pdf-")
	if err != nil {
		return chatPDFText{}, err
	}
	defer os.RemoveAll(work)
	out := filepath.Join(work, "text.json")
	cmd := runtimeenv.CommandContext(ctx, node, worker, "--input", input, "--output", out, "--max-pages", fmt.Sprint(maxChatPDFPages), "--max-chars", fmt.Sprint(maxChatPDFChars))
	cmd.Dir = work
	cmd.Env = append(os.Environ(), "ELECTRON_RUN_AS_NODE=1")
	cmd.Stderr = io.Discard
	cmd.WaitDelay = 3 * time.Second
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return chatPDFText{}, ctx.Err()
		}
		return chatPDFText{}, err
	}
	info, err := os.Stat(out)
	if err != nil || info.Size() > 32<<20 {
		return chatPDFText{}, errors.New("invalid PDF worker output")
	}
	data, err := os.ReadFile(out)
	if err != nil {
		return chatPDFText{}, err
	}
	var extracted extractedPDF
	if err = json.Unmarshal(data, &extracted); err != nil {
		return chatPDFText{}, err
	}
	return formatChatPDFText(extracted)
}

func formatChatPDFText(pdf extractedPDF) (chatPDFText, error) {
	pageLimit := min(pdf.TotalPages, maxChatPDFPages)
	if len(pdf.Pages) == 0 || len(pdf.Pages) > pageLimit || (!pdf.TextTruncated && len(pdf.Pages) != pageLimit) {
		return chatPDFText{}, errors.New("invalid PDF page count")
	}
	result := chatPDFText{Pages: pdf.TotalPages, Truncated: pdf.TotalPages > pageLimit || pdf.TextTruncated}
	var text strings.Builder
	remaining := maxChatPDFChars
	for i, page := range pdf.Pages {
		if page.Page != i+1 {
			return chatPDFText{}, errors.New("invalid PDF page order")
		}
		header := fmt.Sprintf("--- 第 %d 页 ---\n", page.Page)
		if text.Len() != 0 {
			header = "\n\n" + header
		}
		var started bool
		for _, span := range page.Spans {
			value := strings.TrimSpace(span.Text)
			if value == "" {
				continue
			}
			prefix := " "
			if !started {
				prefix = header
			}
			left := remaining - utf8.RuneCountInString(prefix)
			if left <= 0 {
				result.Truncated = true
				result.Text = text.String()
				return result, nil
			}
			part := []rune(value)
			text.WriteString(prefix)
			text.WriteString(string(part[:min(left, len(part))]))
			remaining = left - min(left, len(part))
			started = true
			result.ExtractedPages = page.Page
			if len(part) > left {
				result.Truncated = true
				result.Text = text.String()
				return result, nil
			}
		}
		// Include blank pages in the examined range, without adding empty sections.
		result.ExtractedPages = page.Page
	}
	result.Text = text.String()
	if result.Text == "" {
		return chatPDFText{}, errChatPDFNoText
	}
	return result, nil
}
