package neoread

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
	"testing"
)

func TestMain(m *testing.M) {
	if os.Getenv("NEOREAD_CORPUS_TEST_CHILD") == "1" {
		runMissingPageCorpusProcess()
		os.Exit(0)
	}
	if node, err := exec.LookPath("node"); err == nil {
		// Go-only suites never request a Pi worker and can run without pnpm install.
		buildWorker := sync.OnceValues(func() (string, error) {
			root, err := filepath.Abs("../../../agent")
			if err != nil {
				return "", err
			}
			build := exec.Command(node, "build.mjs")
			build.Dir = root
			if output, err := build.CombinedOutput(); err != nil {
				return "", fmt.Errorf("build test Pi worker: %w\n%s", err, output)
			}
			return filepath.Join(root, "dist/main.mjs"), nil
		})
		piRuntimePaths = func() (string, string, error) {
			if worker := os.Getenv("NEOREAD_AGENT"); worker != "" {
				return node, worker, nil
			}
			worker, err := buildWorker()
			return node, worker, err
		}
	}
	if os.Getenv("NEOREAD_TEST_AGY") != "1" {
		// Prevent ordinary unit tests from spawning a real local agy CLI when
		// installed on PATH; explicit NEOREAD_AGY_BIN overrides still work.
		agyExecutable = func() (string, error) {
			if os.Getenv("NEOREAD_AGY_BIN") == "" {
				return "", exec.ErrNotFound
			}
			return defaultAgyExecutable()
		}
	}
	os.Exit(m.Run())
}

// writeTestProcessor prepares a worker for Go tests that cross the subprocess
// boundary. It uses the same Node invocation as the production processor.
func writeTestProcessor(t *testing.T, path, source string) {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is required to exercise the processor subprocess")
	}
	if err := os.WriteFile(path, []byte(source), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NEOREAD_NODE", node)
}

// testSymlink skips only when the host cannot grant the test's link privilege.
func testSymlink(t *testing.T, target, path string) {
	t.Helper()
	if err := os.Symlink(target, path); err != nil {
		if errors.Is(err, os.ErrPermission) ||
			(runtime.GOOS == "windows" && errors.Is(err, syscall.Errno(1314))) {
			t.Skipf("cannot create symlink: %v", err)
		}
		t.Fatal(err)
	}
}
