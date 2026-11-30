package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"

	"neoread.local/server/internal/runtimeenv"
)

var googleTranslateEndpoint = "https://translate.googleapis.com/translate_a/single"
var selectionGoogleClient = func() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = runtimeenv.Proxy
	return &http.Client{
		Transport:     transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}()

var (
	errGoogleNetwork  = errors.New("无法连接 Google 翻译，请检查代理设置，或改用 AI 精译")
	errGoogleLimit    = errors.New("Google 翻译请求过于频繁，请稍后重试或改用 AI 精译")
	errGoogleResponse = errors.New("Google 翻译未返回可用译文，请重试或改用 AI 精译")
)

func translateGoogleSelection(ctx context.Context, text string) (selectionTranslationOutput, error) {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	var result selectionTranslationOutput
	result.Source = "google"
	remaining := text
	for remaining != "" {
		part, rest := googleSelectionChunk(remaining)
		remaining = rest
		u, err := url.Parse(googleTranslateEndpoint)
		if err != nil {
			return selectionTranslationOutput{}, errGoogleNetwork
		}
		q := url.Values{"client": {"gtx"}, "sl": {"auto"}, "tl": {"zh-CN"}, "dt": {"t"}, "q": {part}}
		if part == text && len([]rune(text)) <= 80 {
			q.Add("dt", "bd")
		}
		u.RawQuery = q.Encode()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
		if err != nil {
			return selectionTranslationOutput{}, errGoogleNetwork
		}
		response, err := selectionGoogleClient.Do(req)
		if err != nil {
			return selectionTranslationOutput{}, errGoogleNetwork
		}
		if response.StatusCode != http.StatusOK {
			response.Body.Close()
			if response.StatusCode == http.StatusTooManyRequests {
				return selectionTranslationOutput{}, errGoogleLimit
			}
			return selectionTranslationOutput{}, errGoogleResponse
		}
		data, err := io.ReadAll(io.LimitReader(response.Body, (512<<10)+1))
		response.Body.Close()
		if err != nil || len(data) > 512<<10 {
			return selectionTranslationOutput{}, errGoogleResponse
		}
		translated, dict, err := decodeGoogleSelection(data)
		if err != nil {
			return selectionTranslationOutput{}, err
		}
		if result.Text != "" {
			result.Text += "\n"
		}
		result.Text += translated
		if part == text {
			result.Dict = dict
		}
	}
	return result, nil
}

// Limit URL-encoded request size, preferably splitting after sentence/word boundaries.
func googleSelectionChunk(text string) (string, string) {
	const budget = 4500
	cost, boundary := 0, 0
	for i, r := range text {
		n := len(url.QueryEscape(string(r)))
		if cost+n > budget {
			if boundary > i/2 {
				i = boundary
			}
			return strings.TrimSpace(text[:i]), strings.TrimSpace(text[i:])
		}
		cost += n
		if unicode.IsSpace(r) || strings.ContainsRune(".!?。！？；;", r) {
			boundary = i + len(string(r))
		}
	}
	return text, ""
}

func decodeGoogleSelection(data []byte) (string, []selectionDictEntry, error) {
	var root []json.RawMessage
	var chunks [][]json.RawMessage
	if json.Unmarshal(data, &root) != nil || len(root) == 0 || json.Unmarshal(root[0], &chunks) != nil {
		return "", nil, errGoogleResponse
	}
	var out strings.Builder
	for _, fields := range chunks {
		var text string
		if len(fields) > 0 && json.Unmarshal(fields[0], &text) == nil {
			out.WriteString(text)
		}
	}
	text := strings.TrimSpace(out.String())
	if text == "" {
		return "", nil, errGoogleResponse
	}
	var dict []selectionDictEntry
	var entries [][]json.RawMessage
	if len(root) > 1 && json.Unmarshal(root[1], &entries) == nil {
		for _, fields := range entries {
			var pos string
			var terms []string
			if len(fields) < 2 || json.Unmarshal(fields[0], &pos) != nil || json.Unmarshal(fields[1], &terms) != nil {
				continue
			}
			var kept []string
			for _, term := range terms {
				if term = strings.TrimSpace(term); term != "" {
					kept = append(kept, term)
				}
				if len(kept) == 6 {
					break
				}
			}
			if len(kept) > 0 {
				dict = append(dict, selectionDictEntry{Pos: pos, Terms: kept})
			}
			if len(dict) == 4 {
				break
			}
		}
	}
	return text, dict, nil
}
