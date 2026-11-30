package neoread

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/md5" // Required by the Baidu API protocol.
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"

	"neoread.local/server/internal/runtimeenv"
)

type selectionProviderEndpoints struct{ tencent, baidu, deepLFree, deepLPro string }

var defaultSelectionEndpoints = selectionProviderEndpoints{
	"https://tmt.tencentcloudapi.com/",
	"https://fanyi-api.baidu.com/api/trans/vip/translate",
	"https://api-free.deepl.com/v2/translate",
	"https://api.deepl.com/v2/translate",
}

var selectionHTTPClient = func() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = runtimeenv.Proxy
	return &http.Client{
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}()

var errSelectionCredentials = errors.New("请先在设置 → 阅读 → 划词翻译配置密钥，或改用 AI 精译")

type selectionProviderError struct {
	kind   ErrorKind
	status int
}

func (e *selectionProviderError) Error() string {
	switch e.kind {
	case ErrorAuthentication:
		return "认证失败，请检查划词翻译密钥"
	case ErrorPermission:
		return "此账号无权使用该翻译服务，请检查服务是否已开通"
	case ErrorBilling:
		return "翻译服务余额或额度不足"
	case ErrorLimit:
		return "翻译请求过于频繁，请稍后重试或改用 AI 精译"
	case ErrorTimeout:
		return "翻译服务响应超时，请重试或改用 AI 精译"
	case ErrorNetwork:
		return "无法连接翻译服务，请检查网络或代理设置"
	case ErrorContext:
		return "选中文字超出此翻译服务限制，请缩短选区"
	case ErrorConfiguration:
		return "翻译服务拒绝请求，请检查服务配置"
	default:
		return "翻译服务未返回可用译文，请重试或改用 AI 精译"
	}
}

func selectionError(kind ErrorKind, status int) *selectionProviderError {
	return &selectionProviderError{kind: kind, status: status}
}

func selectionHTTPError(status int) *selectionProviderError {
	kind := ErrorUpstream
	switch status {
	case 400, 422:
		kind = ErrorConfiguration
	case 401:
		kind = ErrorAuthentication
	case 403:
		kind = ErrorPermission
	case 402, 456:
		kind = ErrorBilling
	case 408, 504:
		kind = ErrorTimeout
	case 413:
		kind = ErrorContext
	case 429:
		kind = ErrorLimit
	}
	return selectionError(kind, status)
}

func doSelectionRequest(req *http.Request, dst any) error {
	res, err := selectionHTTPClient.Do(req)
	if err != nil {
		if req.Context().Err() != nil {
			return req.Context().Err()
		}
		return selectionError(ErrorNetwork, 0)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return selectionHTTPError(res.StatusCode)
	}
	const maxBody = 512 << 10
	data, err := io.ReadAll(io.LimitReader(res.Body, maxBody+1))
	if req.Context().Err() != nil {
		return req.Context().Err()
	}
	if err != nil || len(data) > maxBody || json.Unmarshal(data, dst) != nil {
		return selectionError(ErrorProtocol, http.StatusOK)
	}
	return nil
}

func selectionPOST(ctx context.Context, endpoint, contentType string, body []byte) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, selectionError(ErrorConfiguration, 0)
	}
	req.Header.Set("Content-Type", contentType)
	return req, nil
}

func tc3Authorization(host, contentType, action, service, id, key string, now time.Time, body []byte) string {
	const algorithm = "TC3-HMAC-SHA256"
	const headers = "content-type;host;x-tc-action"
	canonical := fmt.Sprintf("POST\n/\n\ncontent-type:%s\nhost:%s\nx-tc-action:%s\n\n%s\n%x",
		contentType, host, strings.ToLower(action), headers, sha256.Sum256(body))
	date := now.UTC().Format(time.DateOnly)
	scope := date + "/" + service + "/tc3_request"
	toSign := fmt.Sprintf("%s\n%d\n%s\n%x", algorithm, now.Unix(), scope, sha256.Sum256([]byte(canonical)))
	sign := func(key []byte, text string) []byte {
		mac := hmac.New(sha256.New, key)
		mac.Write([]byte(text))
		return mac.Sum(nil)
	}
	signature := sign(sign(sign(sign([]byte("TC3"+key), date), service), "tc3_request"), toSign)
	return fmt.Sprintf("%s Credential=%s/%s, SignedHeaders=%s, Signature=%x", algorithm, id, scope, headers, signature)
}

func translateTencent(ctx context.Context, endpoint string, c selectionTencentConfig, text string) (string, error) {
	body, _ := json.Marshal(struct {
		SourceText, Source, Target string
		ProjectId                  int
	}{text, "auto", "zh", 0})
	const contentType = "application/json; charset=utf-8"
	const action = "TextTranslate"
	req, err := selectionPOST(ctx, endpoint, contentType, body)
	if err != nil {
		return "", err
	}
	now := time.Now()
	region := c.Region
	if region == "" {
		region = "ap-beijing"
	}
	req.Header.Set("X-TC-Action", action)
	req.Header.Set("X-TC-Version", "2018-03-21")
	req.Header.Set("X-TC-Timestamp", strconv.FormatInt(now.Unix(), 10))
	req.Header.Set("X-TC-Region", region)
	req.Header.Set("Authorization", tc3Authorization(req.URL.Host, contentType, action, "tmt", c.SecretID, c.SecretKey, now, body))
	var reply struct {
		Response struct {
			TargetText string
			Error      *struct{ Code string }
		}
	}
	if err = doSelectionRequest(req, &reply); err != nil {
		return "", err
	}
	if upstream := reply.Response.Error; upstream != nil {
		code, _, _ := strings.Cut(upstream.Code, ".")
		kind := ErrorUpstream
		switch code {
		case "AuthFailure":
			kind = ErrorAuthentication
		case "UnauthorizedOperation", "UnsupportedOperation":
			kind = ErrorPermission
		case "RequestLimitExceeded", "LimitExceeded":
			kind = ErrorLimit
		case "ResourceInsufficient", "ResourcesSoldOut":
			kind = ErrorBilling
		case "InvalidParameter", "InvalidParameterValue", "MissingParameter":
			kind = ErrorConfiguration
		}
		if upstream.Code == "FailedOperation.NoFreeAmount" || upstream.Code == "FailedOperation.InArrears" {
			kind = ErrorBilling
		}
		return "", selectionError(kind, http.StatusOK)
	}
	return reply.Response.TargetText, nil
}

func translateBaidu(ctx context.Context, endpoint string, c selectionBaiduConfig, text string) (string, error) {
	var nonce [8]byte
	rand.Read(nonce[:])
	salt := strconv.FormatUint(binary.BigEndian.Uint64(nonce[:]), 10)
	signature := md5.Sum([]byte(c.AppID + text + salt + c.Key))
	form := url.Values{
		"q": {text}, "from": {"auto"}, "to": {"zh"}, "appid": {c.AppID},
		"salt": {salt}, "sign": {fmt.Sprintf("%x", signature)},
	}
	req, err := selectionPOST(ctx, endpoint, "application/x-www-form-urlencoded", []byte(form.Encode()))
	if err != nil {
		return "", err
	}
	var reply struct {
		Code json.RawMessage        `json:"error_code"`
		Rows []struct{ Dst string } `json:"trans_result"`
	}
	if err = doSelectionRequest(req, &reply); err != nil {
		return "", err
	}
	if code := strings.Trim(string(reply.Code), `"`); code != "" && code != "0" && code != "52000" && code != "null" {
		kind := ErrorUpstream
		switch code {
		case "52001":
			kind = ErrorTimeout
		case "52003", "54001":
			kind = ErrorAuthentication
		case "54004":
			kind = ErrorBilling
		case "54003", "54005":
			kind = ErrorLimit
		case "58000", "58002", "90107":
			kind = ErrorPermission
		case "54000", "58001":
			kind = ErrorConfiguration
		}
		return "", selectionError(kind, http.StatusOK)
	}
	parts := make([]string, 0, len(reply.Rows))
	for _, row := range reply.Rows {
		if strings.TrimSpace(row.Dst) != "" {
			parts = append(parts, row.Dst)
		}
	}
	return strings.Join(parts, "\n"), nil
}

func translateDeepL(ctx context.Context, endpoints selectionProviderEndpoints, c selectionDeepLConfig, text string) (string, error) {
	endpoint := endpoints.deepLPro
	if strings.HasSuffix(c.Key, ":fx") {
		endpoint = endpoints.deepLFree
	}
	body, _ := json.Marshal(struct {
		Text   []string `json:"text"`
		Target string   `json:"target_lang"`
	}{[]string{text}, "ZH-HANS"})
	req, err := selectionPOST(ctx, endpoint, "application/json", body)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "DeepL-Auth-Key "+c.Key)
	var reply struct{ Translations []struct{ Text string } }
	if err = doSelectionRequest(req, &reply); err != nil {
		return "", err
	}
	if len(reply.Translations) == 1 {
		return reply.Translations[0].Text, nil
	}
	return "", selectionError(ErrorProtocol, http.StatusOK)
}

// Smaller chunks keep standard Baidu accounts and Tencent's 6000-byte cap
// usable. Never split UTF-8; prefer nearby sentence or word boundaries.
func selectionChunk(text string, budget int, bytesLimit bool) (string, string) {
	cost, boundary := 0, 0
	for i, r := range text {
		n := 1
		if bytesLimit {
			n = len(string(r))
		}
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

func translateSelectionProvider(parent context.Context, endpoints selectionProviderEndpoints, config any, input selectionTranslationInput) (string, error) {
	ctx, cancel := context.WithTimeout(parent, 8*time.Second)
	defer cancel()
	var translate func(string) (string, error)
	budget, bytesLimit := 12000, false
	switch c := config.(type) {
	case selectionTencentConfig:
		budget, bytesLimit = 6000, true
		translate = func(text string) (string, error) { return translateTencent(ctx, endpoints.tencent, c, text) }
	case selectionBaiduConfig:
		budget = 1000
		translate = func(text string) (string, error) { return translateBaidu(ctx, endpoints.baidu, c, text) }
	case selectionDeepLConfig:
		translate = func(text string) (string, error) { return translateDeepL(ctx, endpoints, c, text) }
	case APIConnection:
		// Deliberately independent of the main Agent's model and prompt.
		c.Protocol = "openai"
		result, err := streamCompletion(ctx, c, completionRequest{Model: c.Model, DisableThinking: true}, AIInput{
			Prompt: selectionTranslationPrompt(input, ""), SourceOnly: true,
		}, nil)
		if err != nil {
			return "", err
		}
		if text := strings.TrimSpace(result.Text); text != "" {
			return text, nil
		}
		return "", selectionError(ErrorProtocol, http.StatusOK)
	default:
		return "", errSelectionCredentials
	}
	var translated []string
	for remaining := strings.TrimSpace(input.Text); remaining != ""; {
		part, rest := selectionChunk(remaining, budget, bytesLimit)
		result, err := translate(part)
		if err != nil {
			return "", err
		}
		if result = strings.TrimSpace(result); result == "" {
			return "", selectionError(ErrorProtocol, http.StatusOK)
		}
		translated = append(translated, result)
		remaining = rest
	}
	return strings.Join(translated, "\n"), nil
}

func selectionFailure(err error) (kind ErrorKind, upstream int) {
	var provider *selectionProviderError
	var api *apiFailure
	switch {
	case errors.Is(err, errSelectionCredentials):
		return ErrorConfiguration, 0
	case errors.As(err, &provider):
		return provider.kind, provider.status
	case errors.As(err, &api):
		return errorKind(err), api.Status
	default:
		return errorKind(err), 0
	}
}

func (s *Server) onlineSelection(ctx context.Context, engine string, credential any, input selectionTranslationInput) (string, error) {
	endpoints := defaultSelectionEndpoints
	if s.selectionEndpoints != nil {
		endpoints = *s.selectionEndpoints
	}
	started := time.Now()
	text, err := translateSelectionProvider(ctx, endpoints, credential, input)
	if err != nil && ctx.Err() == nil {
		kind, status := selectionFailure(err)
		s.diagnosticEvent(slog.LevelWarn, "selection.provider.failed", "requestId", requestID(ctx),
			"provider", engine, "httpStatus", status, "durationMs", time.Since(started).Milliseconds(), "errorCode", string(kind))
	}
	return text, err
}

func (s *Server) testSelectionProvider(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Engine string `json:"engine"`
	}
	if !decode(w, r, &request) {
		return
	}
	if !validSelectionProvider(request.Engine) {
		fail(w, http.StatusBadRequest, "请选择可测试的在线划词引擎")
		return
	}
	credential := s.aiConfig().SelectionTranslation.credential(request.Engine)
	started := time.Now()
	text, err := s.onlineSelection(r.Context(), request.Engine, credential, selectionTranslationInput{Text: "attention"})
	if r.Context().Err() != nil {
		return
	}
	result := struct {
		OK        bool   `json:"ok"`
		LatencyMS int64  `json:"latencyMs"`
		Text      string `json:"text,omitempty"`
		Error     string `json:"error,omitempty"`
	}{OK: err == nil, LatencyMS: time.Since(started).Milliseconds(), Text: text}
	if err != nil {
		result.Error = selectionErrorMessage(err)
	}
	respond(w, http.StatusOK, result)
}

func selectionErrorMessage(err error) string {
	if errors.Is(err, context.DeadlineExceeded) {
		return selectionError(ErrorTimeout, 0).Error()
	}
	return err.Error()
}
