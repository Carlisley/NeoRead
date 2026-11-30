package neoread

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"unicode"
)

type selectionDictionary struct {
	once    sync.Once
	db      *sql.DB
	entries int
}

var dictionaryHeadword = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9'’.-]*(?: [A-Za-z][A-Za-z0-9'’.-]*)?$`)
var dictionaryPOS = regexp.MustCompile(`^(n|v|vt|vi|adj|adv|prep|pron|conj|interj|int|art|num|aux|abbr|pl|suf|pref)\.\s*`)

func dictionaryWord(text string) string {
	text = strings.TrimFunc(text, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsPunct(r) })
	text = strings.Join(strings.Fields(text), " ")
	if len([]rune(text)) > 48 || !dictionaryHeadword.MatchString(text) {
		return ""
	}
	return strings.ToLower(strings.ReplaceAll(text, "’", "'"))
}

func selectionDictionaryPath() string {
	if path := os.Getenv("NEOREAD_DICT_DB"); path != "" {
		return path
	}
	exe, _ := os.Executable()
	// Desktop and packaged sidecars share a directory with the dictionary.
	// Standalone go run may instead read the source-tree build cache.
	for _, path := range []string{filepath.Join(filepath.Dir(exe), "ecdict.sqlite"), filepath.Join("assets", "ecdict.sqlite")} {
		if _, err := os.Stat(path); err == nil {
			return path
		}
	}
	return ""
}

func openSelectionDictionary(path string) (*sql.DB, int, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, 0, err
	}
	u := url.URL{Scheme: "file", Path: filepath.ToSlash(abs), RawQuery: "mode=ro&immutable=1&_pragma=query_only(1)"}
	if !strings.HasPrefix(u.Path, "/") {
		u.Path = "/" + u.Path
	}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, 0, err
	}
	db.SetMaxOpenConns(4)
	var count int
	err = db.QueryRow("SELECT value FROM metadata WHERE key = 'entries'").Scan(&count)
	if err != nil {
		// Local overrides built without metadata can still be opened.
		err = db.QueryRow("SELECT count(*) FROM entries").Scan(&count)
	}
	if err == nil && count > 0 {
		_, err = db.Exec("SELECT word, display, phonetic, translation FROM entries LIMIT 0; SELECT form, lemma FROM lemmas LIMIT 0")
		if err == nil {
			return db, count, nil
		}
	}
	db.Close()
	return nil, 0, errors.New("dictionary unavailable")
}

func (s *Server) localSelectionDictionary() *selectionDictionary {
	d := &s.selectionDict
	d.once.Do(func() {
		if path := selectionDictionaryPath(); path != "" {
			db, entries, err := openSelectionDictionary(path)
			if err != nil {
				s.diagnosticEvent(slog.LevelWarn, "selection.dictionary.unavailable", "errorCode", "open_failed")
				return
			}
			d.db, d.entries = db, entries
		}
	})
	return d
}

func (d *selectionDictionary) close() {
	d.once.Do(func() {})
	if d.db != nil {
		d.db.Close()
	}
}

func (s *Server) selectionTranslationStatus(w http.ResponseWriter, r *http.Request) {
	d := s.localSelectionDictionary()
	respond(w, http.StatusOK, struct {
		DictAvailable bool `json:"dictAvailable"`
		DictEntries   int  `json:"dictEntries"`
	}{d.db != nil, d.entries})
}

func (d *selectionDictionary) lookup(ctx context.Context, word string) (selectionTranslationOutput, bool) {
	if d.db == nil {
		return selectionTranslationOutput{}, false
	}
	out, ok := d.entry(ctx, word)
	var lemma string
	err := d.db.QueryRowContext(ctx, "SELECT lemma FROM lemmas WHERE form = ?", word).Scan(&lemma)
	if ok {
		if err == nil && lemma != word {
			out.Lemma = lemma
		}
		return out, true
	}
	if err == nil && lemma != word {
		if out, ok = d.entry(ctx, lemma); ok {
			out.Lemma = out.Word
			return out, true
		}
	}
	for _, base := range selectionBaseForms(word) {
		if out, ok = d.entry(ctx, base); ok {
			out.Lemma = out.Word
			return out, true
		}
	}
	return selectionTranslationOutput{}, false
}

func (d *selectionDictionary) entry(ctx context.Context, key string) (selectionTranslationOutput, bool) {
	out := selectionTranslationOutput{Source: "dict"}
	var raw string
	err := d.db.QueryRowContext(ctx, "SELECT display, phonetic, translation FROM entries WHERE word = ?", key).
		Scan(&out.Word, &out.Phonetic, &raw)
	if err != nil {
		return out, false
	}
	var lines []string
	for _, line := range strings.Split(strings.ReplaceAll(raw, `\n`, "\n"), "\n") {
		if line = strings.TrimSpace(line); line == "" {
			continue
		}
		pos := dictionaryPOS.FindString(line)
		terms := strings.TrimSpace(strings.TrimPrefix(line, pos))
		if terms != "" {
			out.Dict = append(out.Dict, selectionDictEntry{strings.TrimSpace(pos), []string{terms}})
			lines = append(lines, line)
		}
	}
	out.Text = strings.Join(lines, "\n")
	return out, out.Text != ""
}

func selectionBaseForms(word string) []string {
	if len(word) < 4 || strings.ContainsAny(word, " -'") {
		return nil
	}
	if stem, ok := strings.CutSuffix(word, "ies"); ok {
		return []string{stem + "y"}
	}
	for _, suffix := range []string{"ing", "ed"} {
		if stem, ok := strings.CutSuffix(word, suffix); ok && len(stem) >= 2 {
			n := len(stem)
			if stem[n-1] == stem[n-2] && strings.ContainsRune("bdgmnprt", rune(stem[n-1])) {
				return []string{stem[:n-1], stem, stem + "e"}
			}
			if strings.HasSuffix(stem, "i") {
				return []string{stem[:n-1] + "y", stem, stem + "e"}
			}
			return []string{stem, stem + "e"}
		}
	}
	if stem, ok := strings.CutSuffix(word, "es"); ok {
		if strings.HasSuffix(stem, "ch") || strings.HasSuffix(stem, "sh") || strings.HasSuffix(stem, "s") || strings.HasSuffix(stem, "x") || strings.HasSuffix(stem, "z") {
			return []string{stem, word[:len(word)-1]}
		}
	}
	if stem, ok := strings.CutSuffix(word, "s"); ok && !strings.HasSuffix(word, "ss") {
		return []string{stem}
	}
	return nil
}
