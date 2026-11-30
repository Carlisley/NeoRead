package neoread

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"neoread.local/server/internal/runtimeenv"
)

const agyProviderID = "antigravity"

var agyExecutable = defaultAgyExecutable

func defaultAgyExecutable() (string, error) {
	if path := os.Getenv("NEOREAD_AGY_BIN"); path != "" {
		if !filepath.IsAbs(path) {
			return "", errors.New("NEOREAD_AGY_BIN must be absolute")
		}
		return exec.LookPath(path)
	}
	return exec.LookPath("agy")
}

type agySession struct {
	SessionID string
	Models    struct {
		CurrentModelID  string
		AvailableModels []struct{ ModelID, Name string }
	}
	ConfigOptions []struct {
		ID, CurrentValue string
		Options          []struct{ Value, Name string }
	}
	Modes struct{ CurrentModeID string }
}
type agyClient struct {
	ctx     context.Context
	lines   *bufio.Scanner
	life    *rpcLifecycle
	session agySession
	image   bool
	next    int
}

// Each call owns a CLI and an empty workspace. The provider handles its own
// login; never give it the loopback API token or any NeoRead runtime secrets.
func withAgySession(ctx context.Context, root, system string, command func(context.Context) *exec.Cmd, use func(*agyClient) error) error {
	dir, err := filepath.Abs(filepath.Join(root, "ai-work"))
	if err != nil {
		return err
	}
	if err = os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	work, err := os.MkdirTemp(dir, "agy-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	cmd := command(ctx)
	cmd.Dir = work
	cmd.Stderr = io.Discard
	for _, v := range os.Environ() {
		if !strings.HasPrefix(strings.ToUpper(v), "NEOREAD_") {
			cmd.Env = append(cmd.Env, v)
		}
	}
	cmd.WaitDelay = time.Second
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	defer stdin.Close()
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	defer stdout.Close()
	if err = cmd.Start(); err != nil {
		return generationError(ErrorConfiguration, "无法启动 Antigravity CLI")
	}
	life := newRPCLifecycle(ctx, cmd, stdin, stdout)
	defer func() { life.close(); _ = cmd.Wait() }()
	c := &agyClient{ctx: ctx, life: life, lines: bufio.NewScanner(stdout)}
	c.lines.Buffer(make([]byte, 64<<10), 4<<20)
	var hello struct {
		ProtocolVersion   int
		AgentCapabilities struct {
			PromptCapabilities struct{ Image bool }
			Meta               struct {
				Antigravity struct{ SystemPrompt struct{ Append bool } }
			} `json:"_meta"`
		}
	}
	err = c.call("initialize", map[string]any{"protocolVersion": 1, "clientCapabilities": map[string]any{}, "clientInfo": map[string]string{"name": "neoread", "version": "1"}}, &hello, nil)
	if err != nil {
		return err
	}
	if hello.ProtocolVersion != 1 {
		return agyProtocol()
	}
	c.image = hello.AgentCapabilities.PromptCapabilities.Image
	params := map[string]any{"cwd": work, "mcpServers": []any{}}
	if system != "" {
		if !hello.AgentCapabilities.Meta.Antigravity.SystemPrompt.Append {
			return generationError(ErrorCapability, "此版 Antigravity 不支持阅读助手系统指令")
		}
		params["_meta"] = map[string]any{"antigravity": map[string]any{"systemPrompt": map[string]string{"append": system}}}
	}
	if err = c.call("session/new", params, &c.session, nil); err != nil {
		return err
	}
	sid := c.session.SessionID
	if sid == "" {
		return agyProtocol()
	}
	life.setCancel(map[string]any{"jsonrpc": "2.0", "method": "session/cancel", "params": map[string]string{"sessionId": sid}})
	if c.session.Modes.CurrentModeID != "" && c.session.Modes.CurrentModeID != "default" {
		if err = c.call("session/set_mode", map[string]string{"sessionId": sid, "modeId": "default"}, nil, nil); err != nil {
			return err
		}
	}
	return use(c)
}

func agyCommand(path string) func(context.Context) *exec.Cmd {
	return func(ctx context.Context) *exec.Cmd {
		// runtimeenv observes cancellation during desktop environment discovery.
		// After start, lifecycle owns the cancel frame and hard-kill deadline.
		cmd := runtimeenv.CommandContext(ctx, path, "acp", "--stdio", "--sandbox", "--include-default-customizations=false")
		cmd.Cancel = nil
		return cmd
	}
}
func agyProtocol() error { return generationError(ErrorProtocol, "Antigravity ACP 协议响应无效") }

type agyUpdate struct {
	SessionID string
	Update    struct {
		SessionUpdate string
		Content       struct{ Type, Text string }
	}
}

func (c *agyClient) call(method string, params, result any, update func(agyUpdate) error) error {
	if err := c.ctx.Err(); err != nil {
		return err
	}
	c.next++
	err := c.life.send(map[string]any{"jsonrpc": "2.0", "id": c.next, "method": method, "params": params})
	if err != nil {
		return generationError(ErrorNetwork, "Antigravity ACP 写入中断")
	}
	for c.lines.Scan() {
		if err := c.ctx.Err(); err != nil {
			return err
		}
		var msg struct {
			JSONRPC, Method    string
			ID, Params, Result json.RawMessage
			Error              *struct {
				Code    int
				Message string
			}
		}
		if !utf8.Valid(c.lines.Bytes()) || json.Unmarshal(c.lines.Bytes(), &msg) != nil || msg.JSONRPC != "2.0" {
			return agyProtocol()
		}
		if msg.Method != "" {
			if len(msg.ID) > 0 {
				reply := map[string]any{"jsonrpc": "2.0", "id": msg.ID}
				if msg.Method == "session/request_permission" {
					reply["result"] = map[string]any{"outcome": map[string]string{"outcome": "cancelled"}}
				} else {
					reply["error"] = map[string]any{"code": -32601, "message": "Client operation unavailable"}
				}
				if err := c.life.send(reply); err != nil {
					return generationError(ErrorNetwork, "Antigravity ACP 连接中断")
				}
			} else if msg.Method == "session/update" && update != nil {
				var p agyUpdate
				if json.Unmarshal(msg.Params, &p) != nil || p.SessionID == "" {
					return agyProtocol()
				}
				if p.SessionID == c.session.SessionID {
					if err := update(p); err != nil {
						return err
					}
				}
			}
			continue
		}
		if string(msg.ID) != fmt.Sprint(c.next) {
			return agyProtocol()
		}
		if msg.Error != nil {
			if msg.Error.Code == -32000 && strings.Contains(strings.ToLower(msg.Error.Message), "auth") {
				return generationError(ErrorAuthentication, "请先在终端运行 agy acp --login 登录")
			}
			return generationError(ErrorUpstream, fmt.Sprintf("Antigravity %s 失败（%d）", method, msg.Error.Code))
		}
		if len(msg.Result) == 0 || string(msg.Result) == "null" || (result != nil && json.Unmarshal(msg.Result, result) != nil) {
			return agyProtocol()
		}
		return nil
	}
	if err := c.ctx.Err(); err != nil {
		return err
	}
	return generationError(ErrorNetwork, "Antigravity ACP 连接中断")
}

// ACP advertises family IDs in configOptions.model, and concrete IDs in
// availableModels. Only expose combinations present in the same snapshot.
func (s agySession) catalog() []AgentModel {
	var models []AgentModel
	for _, option := range s.ConfigOptions {
		if option.ID != "model" {
			continue
		}
		for _, base := range option.Options {
			m := AgentModel{ID: base.Value, Name: base.Name, Default: base.Value == option.CurrentValue}
			matched := false
			for _, wire := range s.Models.AvailableModels {
				if wire.ModelID == base.Value {
					matched = true
					continue
				}
				level, ok := strings.CutPrefix(wire.ModelID, base.Value+"-")
				if ok && validEffort(agyProviderID, level) {
					matched = true
					m.SupportedEfforts = append(m.SupportedEfforts, level)
				}
			}
			if !matched {
				continue
			}
			m.EffortInfo = &APIEffortInfo{Mode: "fixed"}
			if len(m.SupportedEfforts) > 0 {
				m.EffortInfo.Mappings = map[string]string{}
				for _, level := range m.SupportedEfforts {
					m.EffortInfo.Mappings[level] = level
				}
				if len(m.SupportedEfforts) > 1 {
					m.EffortInfo.Mode = "levels"
				}
			}
			models = append(models, m)
		}
	}
	return models
}

type agyACPAdapter struct {
	root   string
	config AIConfig
	task   modelTask
}

func (a agyACPAdapter) Stream(ctx context.Context, req GenerateRequest, emit func(ProviderEvent) error) (GenerateResult, error) {
	path, err := agyExecutable()
	if err != nil {
		return GenerateResult{}, generationError(ErrorConfiguration, "未找到 Antigravity CLI")
	}
	var result GenerateResult
	err = withAgySession(ctx, a.root, req.Input.systemPrompt(), agyCommand(path), func(c *agyClient) error {
		var err error
		result, err = a.prompt(c, req.Input, emit)
		return err
	})
	if err != nil {
		return GenerateResult{}, err
	}
	return result, nil
}

func (a agyACPAdapter) prompt(c *agyClient, in AIInput, emit func(ProviderEvent) error) (GenerateResult, error) {
	task := a.task
	models, efforts := a.config.Models, a.config.Efforts
	if task == taskTranslation {
		models, efforts = a.config.TranslationModels, a.config.TranslationEfforts
	}
	if len(in.images()) > 0 {
		if !c.image {
			return GenerateResult{}, generationError(ErrorCapability, "此 Antigravity CLI 不支持图片")
		}
		task = taskVision
		models, efforts = a.config.VisionModels, a.config.VisionEfforts
	}
	selected := models[agyProviderID]
	level := efforts[agyProviderID][selected]
	catalog := c.session.catalog()
	if selected == "" {
		selected = defaultTaskModel(task, agyProviderID, catalog)
	}
	var wire string
	for _, m := range catalog {
		if m.ID != selected && !(selected == "" && m.Default) {
			continue
		}
		wire = m.ID
		if len(m.SupportedEfforts) > 0 {
			if level == "" {
				level = "medium"
				if !slices.Contains(m.SupportedEfforts, level) {
					level = m.SupportedEfforts[0]
				}
			}
			if !slices.Contains(m.SupportedEfforts, level) {
				return GenerateResult{}, generationError(ErrorModel, "当前模型不支持所选 Effort，请重新选择")
			}
			wire += "-" + level
		}
		break
	}
	if wire == "" {
		return GenerateResult{}, generationError(ErrorModel, "Antigravity 模型不可用，请重新选择")
	}
	sid := c.session.SessionID
	if wire != c.session.Models.CurrentModelID {
		if err := c.call("session/set_model", map[string]string{"sessionId": sid, "modelId": wire}, nil, nil); err != nil {
			return GenerateResult{}, err
		}
	}
	parts := []map[string]string{{"type": "text", "text": in.Prompt}}
	for _, b := range in.images() {
		parts = append(parts, map[string]string{"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString(b)})
	}
	var text strings.Builder
	var stop struct{ StopReason string }
	if emit != nil {
		if err := emit(ProviderEvent{Metrics: []ModelTokens{{Model: wire}}}); err != nil {
			return GenerateResult{}, err
		}
	}
	err := c.call("session/prompt", map[string]any{"sessionId": sid, "prompt": parts}, &stop, func(p agyUpdate) error {
		u := p.Update
		if u.SessionUpdate == "tool_call" {
			return generationError(ErrorPermission, "阅读模式不支持 CLI 工具调用")
		}
		if u.Content.Type != "text" {
			return nil
		}
		var e ProviderEvent
		switch u.SessionUpdate {
		case "agent_message_chunk":
			if text.Len()+len(u.Content.Text) > 1<<20 {
				return generationError(ErrorLimit, "回答超过 1 MiB 限制")
			}
			text.WriteString(u.Content.Text)
			e.Text = u.Content.Text
		case "agent_thought_chunk":
			e.Reasoning = u.Content.Text
		default:
			return nil
		}
		if emit != nil {
			return emit(e)
		}
		return nil
	})
	if err != nil {
		return GenerateResult{}, err
	}
	if stop.StopReason == "cancelled" {
		return GenerateResult{}, generationError(ErrorCanceled, "Antigravity 已取消回答")
	}
	if stop.StopReason == "max_tokens" || stop.StopReason == "max_turn_requests" {
		return GenerateResult{}, generationError(ErrorLimit, "Antigravity 达到本轮输出上限")
	}
	if stop.StopReason != "end_turn" || strings.TrimSpace(text.String()) == "" {
		return GenerateResult{}, generationError(ErrorUpstream, "Antigravity 未返回完整回答")
	}
	return GenerateResult{Text: text.String(), FinishReason: "stop"}, nil
}
