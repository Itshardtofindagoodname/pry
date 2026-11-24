// Package ignore implements .pryremove matching (gitignore-style globs).
package ignore

import (
	"regexp"
	"strings"
)

type rule struct {
	re      *regexp.Regexp
	neg     bool
	dirOnly bool
}

type Matcher struct{ rules []rule }

// Always are never tracked, whatever .pryremove says.
var Always = []string{".pry", ".git"}

func Parse(text string) *Matcher {
	m := &Matcher{}
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimRight(line, "\r \t")
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		r := rule{}
		if strings.HasPrefix(line, "!") {
			r.neg = true
			line = line[1:]
		}
		if strings.HasSuffix(line, "/") {
			r.dirOnly = true
			line = strings.TrimRight(line, "/")
		}
		anchored := strings.Contains(line, "/")
		line = strings.TrimPrefix(line, "/")
		re, err := regexp.Compile(globToRe(line, anchored))
		if err != nil {
			continue
		}
		r.re = re
		m.rules = append(m.rules, r)
	}
	return m
}

func globToRe(g string, anchored bool) string {
	var b strings.Builder
	if anchored {
		b.WriteString("^")
	} else {
		b.WriteString("(?:^|/)")
	}
	for i := 0; i < len(g); i++ {
		c := g[i]
		switch c {
		case '*':
			if i+1 < len(g) && g[i+1] == '*' {
				i++
				if i+1 < len(g) && g[i+1] == '/' {
					i++
					b.WriteString("(?:.*/)?")
				} else {
					b.WriteString(".*")
				}
			} else {
				b.WriteString("[^/]*")
			}
		case '?':
			b.WriteString("[^/]")
		case '[':
			j := strings.IndexByte(g[i:], ']')
			if j < 0 {
				b.WriteString(`\[`)
			} else {
				b.WriteString(g[i : i+j+1])
				i += j
			}
		default:
			b.WriteString(regexp.QuoteMeta(string(c)))
		}
	}
	b.WriteString("$")
	return b.String()
}

// Match reports whether rel (slash-separated) is ignored. Parent directories are checked too.
func (m *Matcher) Match(rel string, isDir bool) bool {
	parts := strings.Split(rel, "/")
	for i := range parts {
		for _, a := range Always {
			if parts[i] == a {
				return true
			}
		}
	}
	for i := 1; i < len(parts); i++ {
		if m.match(strings.Join(parts[:i], "/"), true) {
			return true
		}
	}
	return m.match(rel, isDir)
}

func (m *Matcher) match(rel string, isDir bool) bool {
	ignored := false
	for _, r := range m.rules {
		if r.dirOnly && !isDir {
			continue
		}
		if r.re.MatchString(rel) {
			ignored = !r.neg
		}
	}
	return ignored
}

// Defaults builds a starter .pryremove by looking at what kind of project dir is.
func Defaults(has func(name string) bool) string {
	var b strings.Builder
	b.WriteString("# .pryremove - things pry will never save (same idea as .gitignore, but yours).\n# Patterns: *.log   build/   /root-only   **/cache   !keep-me.log\n\n")
	b.WriteString("# OS & editor noise\n.DS_Store\nThumbs.db\n*.swp\n.idea/\n\n")
	add := func(title string, lines ...string) {
		b.WriteString("# " + title + "\n" + strings.Join(lines, "\n") + "\n\n")
	}
	if has("package.json") {
		add("Node / JS / React", "node_modules/", "dist/", "build/", ".next/", ".nuxt/", ".turbo/", ".parcel-cache/", "coverage/", "*.tsbuildinfo")
	}
	if has("go.mod") {
		add("Go", "vendor/", "*.exe", "*.test", "*.out")
	}
	if has("requirements.txt") || has("pyproject.toml") || has("setup.py") {
		add("Python", "__pycache__/", "*.pyc", ".venv/", "venv/", ".pytest_cache/", ".mypy_cache/", "*.egg-info/")
	}
	if has("Cargo.toml") {
		add("Rust", "target/")
	}
	if has("pom.xml") || has("build.gradle") || has("build.gradle.kts") {
		add("Java / Kotlin", "target/", "build/", ".gradle/", "*.class")
	}
	if has("pubspec.yaml") {
		add("Dart / Flutter", ".dart_tool/", "build/")
	}
	b.WriteString("# Secrets & logs (remove these lines if you want them backed up too)\n.env\n.env.*\n*.log\n")
	return b.String()
}
