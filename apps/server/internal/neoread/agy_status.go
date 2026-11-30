package neoread

import (
	"context"
	"log/slog"
	"time"
)

type agyStatusCache struct {
	path     string
	at       time.Time
	provider Provider
}

func agyCatalogKey(path string) string { return agyProviderID + ":" + path }

func (s *Server) discoverAgy(ctx context.Context, path string) ([]AgentModel, error) {
	var models []AgentModel
	err := withAgySession(ctx, s.Store.Root, "", agyCommand(path), func(c *agyClient) error {
		models = c.session.catalog()
		if len(models) == 0 {
			return agyProtocol()
		}
		return nil
	})
	return models, err
}

func (s *Server) agyStatus(ctx context.Context, skip, refresh bool) Provider {
	p := Provider{ID: agyProviderID, AuthMethod: "cli", Status: "未安装"}
	path, err := agyExecutable()
	if err != nil {
		return p
	}
	p.Installed = true
	if skip {
		p.Status = "已安装"
		return p
	}
	s.modelMu.Lock()
	cache := s.agyStatusCache
	s.modelMu.Unlock()
	if !refresh && path == cache.path && time.Since(cache.at) < 30*time.Second {
		return cache.provider
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	started := time.Now()
	models, err := s.discoverAgy(ctx, path)
	if err != nil {
		s.diagnosticEvent(slog.LevelWarn, "agy.discovery.failed", "requestId", requestID(ctx), "errorCode", errorKind(err), "durationMs", time.Since(started).Milliseconds())
	}
	switch {
	case err == nil:
		p.Authenticated = true
		p.Status = "已登录"
	case errorKind(err) == ErrorAuthentication:
		p.Status = "需终端登录"
	default:
		p.Status = "无法连接 CLI"
	}
	s.modelMu.Lock()
	defer s.modelMu.Unlock()
	if ctx.Err() != context.Canceled {
		s.agyStatusCache = agyStatusCache{path, time.Now(), p}
		if err == nil {
			if s.modelCache == nil {
				s.modelCache = map[string]modelCatalogEntry{}
			}
			s.modelCache[agyCatalogKey(path)] = modelCatalogEntry{models, time.Now().Add(modelCatalogTTL)}
		} else {
			delete(s.modelCache, agyCatalogKey(path))
		}
	}
	return p
}
