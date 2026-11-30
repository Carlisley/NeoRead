package neoread

import (
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
)

func selectionDictFixture(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "dict test #.sqlite")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	_, err = db.Exec(`
		CREATE TABLE entries (word TEXT PRIMARY KEY, display TEXT, phonetic TEXT, translation TEXT);
		CREATE TABLE lemmas (form TEXT PRIMARY KEY, lemma TEXT);
		INSERT INTO entries VALUES
		  ('matrix', 'matrix', 'meɪtrɪks', 'n. 矩阵\nn. 模型'),
		  ('represent', 'represent', 'reprɪzent', 'v. 代表'),
		  ('represented', 'represented', 'reprɪzentɪd', 'v. 表现'),
		  ('run', 'run', 'rʌn', 'v. 运行'),
		  ('gpu', 'GPU', 'dʒi:', 'n. 图形处理器'),
		  ('real-time', 'real-time', '', 'adj. 实时的'),
		  ('inner product', 'inner product', '', 'n. 内积');
		INSERT INTO lemmas VALUES ('matrices', 'matrix'), ('represented', 'represent');
	`)
	if err != nil {
		t.Fatal(err)
	}
	return path
}

func TestSelectionDictionaryReadOnlyAndLemmas(t *testing.T) {
	t.Setenv("NEOREAD_DICT_DB", selectionDictFixture(t))
	s := testServer(t)
	status := request(t, s, "GET", "/api/selection-translation/status", nil)
	if status.Code != 200 || !strings.Contains(status.Body.String(), `"dictEntries":7`) {
		t.Fatal(status.Code, status.Body.String())
	}
	d := s.localSelectionDictionary()
	if _, err := d.db.Exec("DELETE FROM entries"); err == nil {
		t.Fatal("dictionary opened writable")
	}
	for _, tc := range []struct{ input, word, lemma, term string }{
		{"（MATRICES,）", "matrix", "matrix", "矩阵"},
		{"represented", "represented", "represent", "表现"},
		{"running", "run", "run", "运行"},
		{"GPU.", "GPU", "", "图形处理器"},
		{"real-time", "real-time", "", "实时的"},
		{"inner\tproduct", "inner product", "", "内积"},
	} {
		out, ok := d.lookup(t.Context(), dictionaryWord(tc.input))
		if !ok || out.Source != "dict" || out.Word != tc.word || out.Lemma != tc.lemma ||
			!strings.Contains(out.Text, tc.term) || len(out.Dict) == 0 || out.Dict[0].Pos == "" {
			t.Errorf("%q: %+v", tc.input, out)
		}
		if tc.word == "matrix" && (out.Phonetic == "" || len(out.Dict) != 2) {
			t.Errorf("incomplete dictionary metadata: %+v", out)
		}
	}
	for _, in := range []string{"not an entry", "纯中文", "56", strings.Repeat("a", 49)} {
		if dictionaryWord(in) != "" {
			t.Errorf("not a headword: %q", in)
		}
	}
}

func TestSelectionDictionaryMissing(t *testing.T) {
	t.Setenv("NEOREAD_DICT_DB", filepath.Join(t.TempDir(), "missing.sqlite"))
	s := testServer(t)
	status := request(t, s, "GET", "/api/selection-translation/status", nil)
	if status.Code != 200 || !strings.Contains(status.Body.String(), `"dictAvailable":false`) {
		t.Fatal(status.Code, status.Body.String())
	}
	if _, ok := s.localSelectionDictionary().lookup(t.Context(), "word"); ok {
		t.Fatal("missing dictionary returned a result")
	}
}
