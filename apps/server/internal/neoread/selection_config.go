package neoread

import (
	"errors"
	"regexp"
	"strings"
)

type selectionTencentConfig struct {
	SecretID  string `json:"secretId,omitempty"`
	SecretKey string `json:"secretKey,omitempty"`
	HasKey    bool   `json:"hasKey"`
	Region    string `json:"region,omitempty"`
}
type selectionBaiduConfig struct {
	AppID  string `json:"appId,omitempty"`
	Key    string `json:"key,omitempty"`
	HasKey bool   `json:"hasKey"`
}
type selectionDeepLConfig struct {
	Key    string `json:"key,omitempty"`
	HasKey bool   `json:"hasKey"`
}
type SelectionTranslationConfig struct {
	Tencent *selectionTencentConfig `json:"tencent,omitempty"`
	Baidu   *selectionBaiduConfig   `json:"baidu,omitempty"`
	DeepL   *selectionDeepLConfig   `json:"deepl,omitempty"`
	FastAPI *APIConnection          `json:"fastAPI,omitempty"`
}

func (c *SelectionTranslationConfig) public() *SelectionTranslationConfig {
	if c == nil {
		return nil
	}
	out := *c
	if v := c.Tencent; v != nil {
		value := *v
		value.HasKey, value.SecretKey = v.SecretKey != "", ""
		out.Tencent = &value
	}
	if v := c.Baidu; v != nil {
		value := *v
		value.HasKey, value.Key = v.Key != "", ""
		out.Baidu = &value
	}
	if v := c.DeepL; v != nil {
		value := *v
		value.HasKey, value.Key = v.Key != "", ""
		out.DeepL = &value
	}
	if v := c.FastAPI; v != nil {
		value := *v
		value.HasKey, value.Key = v.Key != "", ""
		out.FastAPI = &value
	}
	return &out
}

func (c *SelectionTranslationConfig) credential(engine string) any {
	if c == nil {
		return nil
	}
	switch engine {
	case "tencent":
		if v := c.Tencent; v != nil && v.SecretID != "" && v.SecretKey != "" {
			return *v
		}
	case "baidu":
		if v := c.Baidu; v != nil && v.AppID != "" && v.Key != "" {
			return *v
		}
	case "deepl":
		if v := c.DeepL; v != nil && v.Key != "" {
			return *v
		}
	case "fast-api":
		if v := c.FastAPI; v != nil && v.URL != "" && v.Model != "" && v.Key != "" {
			return *v
		}
	}
	return nil
}

func (c *SelectionTranslationConfig) preferredEngine() string {
	for _, engine := range []string{"tencent", "baidu", "deepl", "fast-api"} {
		if c.credential(engine) != nil {
			return engine
		}
	}
	return "ai"
}

func validSelectionProvider(engine string) bool {
	switch engine {
	case "tencent", "baidu", "deepl", "fast-api":
		return true
	}
	return false
}

var selectionRegion = regexp.MustCompile(`^[a-z][a-z0-9-]{0,39}$`)

func mergeSelectionConfig(in, previous *SelectionTranslationConfig) (*SelectionTranslationConfig, error) {
	if in == nil {
		return previous, nil
	}
	if previous == nil {
		previous = &SelectionTranslationConfig{}
	}
	out := *previous
	var valid = true
	key := func(value string, keep bool, old string) string {
		value = strings.TrimSpace(value)
		if value == "" && keep {
			value = old
		}
		valid = valid && len(value) <= 4096 && !strings.ContainsFunc(value, func(r rune) bool { return r < 32 || r == 127 })
		return value
	}
	if v := in.Tencent; v != nil {
		value := *v
		var old string
		if previous.Tencent != nil {
			old = previous.Tencent.SecretKey
		}
		value.SecretKey, value.HasKey = key(v.SecretKey, v.HasKey, old), false
		value.SecretID, value.Region = strings.TrimSpace(v.SecretID), strings.TrimSpace(v.Region)
		if value.SecretID != "" && !apiIdentifier.MatchString(value.SecretID) ||
			value.SecretKey != "" && value.SecretID == "" || value.Region != "" && !selectionRegion.MatchString(value.Region) {
			return nil, errors.New("请检查腾讯翻译的 Secret ID 和地域")
		}
		out.Tencent = &value
	}
	if v := in.Baidu; v != nil {
		value := *v
		var old string
		if previous.Baidu != nil {
			old = previous.Baidu.Key
		}
		value.Key, value.HasKey = key(v.Key, v.HasKey, old), false
		value.AppID = strings.TrimSpace(v.AppID)
		if value.AppID != "" && !apiIdentifier.MatchString(value.AppID) || value.Key != "" && value.AppID == "" {
			return nil, errors.New("请检查百度翻译的 App ID")
		}
		out.Baidu = &value
	}
	if v := in.DeepL; v != nil {
		var old string
		if previous.DeepL != nil {
			old = previous.DeepL.Key
		}
		out.DeepL = &selectionDeepLConfig{Key: key(v.Key, v.HasKey, old)}
	}
	if v := in.FastAPI; v != nil {
		value := *v
		var old string
		if previous.FastAPI != nil {
			old = previous.FastAPI.Key
		}
		value.Key, value.HasKey = key(v.Key, v.HasKey, old), false
		value.URL, value.Model = strings.TrimSpace(v.URL), strings.TrimSpace(v.Model)
		if value.Protocol != "" && value.Protocol != "openai" {
			return nil, errors.New("独立快模型需要 OpenAI Chat Completions 协议")
		}
		value.Protocol = "openai"
		if err := validateAPI(value); err != nil {
			return nil, err
		}
		if len(value.Model) > 200 {
			return nil, errors.New("快模型名称过长")
		}
		out.FastAPI = &value
	}
	if !valid {
		return nil, errors.New("划词翻译密钥格式无效")
	}
	return &out, nil
}
