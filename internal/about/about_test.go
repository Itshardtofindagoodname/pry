package about

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func put(t *testing.T, root, name, body string) {
	t.Helper()
	p := filepath.Join(root, name)
	os.MkdirAll(filepath.Dir(p), 0o755)
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestGenerate(t *testing.T) {
	d := t.TempDir()
	put(t, d, "package.json", `{"description":"A tiny notes app","dependencies":{"react":"1"},"devDependencies":{"vite":"1"}}`)
	put(t, d, "src/a.js", "x")
	got := Generate(d, "notes")
	for _, want := range []string{"description: A tiny notes app", "javascript", "node", "react", "vite"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in:\n%s", want, got)
		}
	}

	e := t.TempDir()
	put(t, e, "README.md", "# Title\n\n![badge](x)\n\nA command line tool that renames photos by date.\n")
	put(t, e, "go.mod", "module x")
	put(t, e, "main.go", "package main")
	if got := Generate(e, "photo"); !strings.Contains(got, "description: A command line tool that renames photos by date.") || !strings.Contains(got, "tech: go") {
		t.Errorf("readme fallback failed:\n%s", got)
	}

	if got := Generate(t.TempDir(), "empty"); !strings.Contains(got, "description: empty\n") {
		t.Errorf("empty folder:\n%s", got)
	}
}

func TestParse(t *testing.T) {
	desc, tech := Parse("# a comment\nDescription:  A tiny notes app \ntech: Go, react, go, ,Docker\n")
	if desc != "A tiny notes app" {
		t.Errorf("description = %q", desc)
	}
	if strings.Join(tech, ",") != "go,react,docker" {
		t.Errorf("tech = %v", tech)
	}
	if desc, tech := Parse("nothing here"); desc != "" || len(tech) != 0 {
		t.Errorf("empty = %q %v", desc, tech)
	}
}

func TestDetect(t *testing.T) {
	files := map[string]string{
		"go.mod":         "module x",
		"cmd/main.go":    "package main",
		"internal/a.go":  "package internal",
		"README.md":      "# Title\n\nA small tool that keeps notes in one place.\n",
		"node_modules/x": "ignored",
	}
	paths := []string{"go.mod", "cmd/main.go", "internal/a.go", "README.md"}
	desc, tech := Detect(paths, func(p string) ([]byte, error) {
		body, ok := files[p]
		if !ok {
			return nil, os.ErrNotExist
		}
		return []byte(body), nil
	})
	if desc != "A small tool that keeps notes in one place." {
		t.Errorf("description = %q", desc)
	}
	if strings.Join(tech, ",") != "go" {
		t.Errorf("tech = %v", tech)
	}

	// No description source: Detect leaves it empty so a refresh does not replace a hand-written one.
	if desc, tech := Detect([]string{"main.go"}, func(string) ([]byte, error) { return nil, os.ErrNotExist }); desc != "" || strings.Join(tech, ",") != "go" {
		t.Errorf("fallback = %q %v", desc, tech)
	}
}
