// Package about builds the starter .pryabout: a short description and tech tags worked out from the project folder (no AI, just file hints).
package about

import (
	"encoding/json"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

const header = "# .pryabout - what this project is. Shown on the project page (local and deployed). Edit here or on the web.\n"

// marker files and package.json dependencies that name a technology
var markers = map[string]string{
	"go.mod": "go", "Cargo.toml": "rust", "pyproject.toml": "python", "requirements.txt": "python", "setup.py": "python",
	"pom.xml": "java", "build.gradle": "java", "build.gradle.kts": "kotlin", "pubspec.yaml": "flutter", "Gemfile": "ruby",
	"composer.json": "php", "Dockerfile": "docker", "docker-compose.yml": "docker", "tsconfig.json": "typescript", "package.json": "node",
}
var deps = map[string]string{
	"react": "react", "vue": "vue", "svelte": "svelte", "next": "nextjs", "vite": "vite", "express": "express", "esbuild": "esbuild",
	"tailwindcss": "tailwind", "electron": "electron", "expo": "expo", "react-native": "react-native", "astro": "astro",
}
var exts = map[string]string{
	".go": "go", ".rs": "rust", ".py": "python", ".js": "javascript", ".ts": "typescript", ".java": "java",
	".kt": "kotlin", ".rb": "ruby", ".php": "php", ".c": "c", ".cpp": "c++", ".cs": "c#", ".swift": "swift", ".dart": "dart", ".html": "html", ".css": "css",
}

// skipped directories are never inspected: build output, dependencies and pry's own metadata.
var skipped = map[string]bool{"node_modules": true, "vendor": true, "dist": true, "build": true, "target": true}

// Generate returns the text of a starter .pryabout for the folder root.
func Generate(root, name string) string {
	paths := walk(root)
	desc, tech := Detect(paths, func(p string) ([]byte, error) {
		return os.ReadFile(filepath.Join(root, filepath.FromSlash(p)))
	})
	if desc == "" {
		desc = name
		if len(tech) > 0 {
			desc += ": a " + strings.Join(tech[:min(3, len(tech))], ", ") + " project"
		}
	}
	return header + "description: " + oneLine(desc) + "\ntech: " + strings.Join(tech, ", ") + "\n"
}

// Parse reads the description and tech tags out of a .pryabout text. Lines look like
// "description: what it is" and "tech: go, react, docker".
func Parse(text string) (string, []string) {
	desc := ""
	tech := []string{}
	for _, line := range strings.Split(text, "\n") {
		key, value, ok := strings.Cut(strings.TrimSpace(line), ":")
		if !ok {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(key)) {
		case "description":
			desc = oneLine(value)
		case "tech":
			seen := map[string]bool{}
			for _, t := range strings.Split(value, ",") {
				t = strings.ToLower(strings.TrimSpace(t))
				if t != "" && !seen[t] {
					seen[t] = true
					tech = append(tech, t)
				}
			}
		}
	}
	return desc, tech
}

// Detect works out a description and tech tags from file paths and a reader. A caller that has the files
// somewhere other than the local disk (the server's stored tree, for example) uses this directly.
// The description is empty when nothing good was found; Generate supplies its own fallback.
func Detect(paths []string, read func(string) ([]byte, error)) (string, []string) {
	present := make(map[string]bool, len(paths))
	for _, p := range paths {
		present[p] = true
	}
	tags := map[string]bool{}
	for f, t := range markers {
		if present[f] {
			tags[t] = true
		}
	}
	desc := ""
	if present["package.json"] {
		if b, err := read("package.json"); err == nil {
			var p struct {
				Description                   string
				Dependencies, DevDependencies map[string]json.RawMessage
			}
			if json.Unmarshal(b, &p) == nil {
				desc = p.Description
				for _, m := range []map[string]json.RawMessage{p.Dependencies, p.DevDependencies} {
					for d := range m {
						if t, ok := deps[d]; ok {
							tags[t] = true
						}
					}
				}
			}
		}
	}
	if desc == "" { // Cargo.toml / pyproject.toml: a `description = "..."` line
		for _, f := range []string{"Cargo.toml", "pyproject.toml"} {
			if !present[f] {
				continue
			}
			if b, err := read(f); err == nil {
				if m := regexp.MustCompile(`(?m)^description\s*=\s*"([^"]+)"`).FindSubmatch(b); m != nil {
					desc = string(m[1])
					break
				}
			}
		}
	}
	count := map[string]int{}
	for _, p := range paths {
		if t, ok := exts[strings.ToLower(path.Ext(p))]; ok {
			count[t]++
		}
	}
	top := make([]string, 0, len(count))
	for t := range count {
		top = append(top, t)
	}
	sort.Slice(top, func(i, j int) bool {
		return count[top[i]] > count[top[j]] || count[top[i]] == count[top[j]] && top[i] < top[j]
	})
	if len(top) > 0 { // the main language by file count; the rest only if they are marker-confirmed
		tags[top[0]] = true
	}
	if desc == "" {
		desc = fromReadme(present, read)
	}
	list := make([]string, 0, len(tags))
	for t := range tags {
		list = append(list, t)
	}
	sort.Strings(list)
	return oneLine(desc), list
}

// walk lists the files in root that detection cares about, as slash-separated paths relative to root.
func walk(root string) []string {
	var out []string
	n := 0
	filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if b := d.Name(); p != root && (strings.HasPrefix(b, ".") || skipped[b]) {
				return filepath.SkipDir
			}
			return nil
		}
		if n++; n > 5000 {
			return filepath.SkipAll
		}
		if rel, err := filepath.Rel(root, p); err == nil {
			out = append(out, filepath.ToSlash(rel))
		}
		return nil
	})
	return out
}

// fromReadme takes the first prose line of README.md/README: not a heading, badge, image, quote or code fence.
func fromReadme(present map[string]bool, read func(string) ([]byte, error)) string {
	for _, f := range []string{"README.md", "readme.md", "README", "README.txt"} {
		if !present[f] {
			continue
		}
		b, err := read(f)
		if err != nil {
			continue
		}
		for _, l := range strings.Split(string(b), "\n") {
			l = strings.TrimSpace(l)
			if len(l) > 20 && !strings.ContainsAny(l[:1], "#![<>`|-=*_") {
				return l
			}
		}
	}
	return ""
}

func oneLine(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > 300 { // Meta allows 500; stay well under
		s = string(r[:300])
		if i := strings.LastIndex(s, " "); i > 200 {
			s = s[:i]
		}
		s += "…"
	}
	return s
}
