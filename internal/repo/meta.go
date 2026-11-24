package repo

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

type Link struct {
	Label string `json:"label"`
	URL   string `json:"url"`
}

type EditorPrefs struct {
	TabSize int  `json:"tabSize"`
	Wrap    bool `json:"wrap"`
	Lint    bool `json:"lint"`
}

// Meta is a project's "about" page and settings. It lives with the repo on the
// server, so the same project looks the same wherever it is hosted.
type Meta struct {
	Name          string            `json:"name"`
	Description   string            `json:"description"`
	Website       string            `json:"website"`
	License       string            `json:"license"`
	Topics        []string          `json:"topics"`
	Visibility    string            `json:"visibility"`       // public | org | private | inherit (inherit: same as the folder)
	Folder        string            `json:"folder,omitempty"` // the folder this project lives in, e.g. team/inner (set by the server, never by a settings save)
	Icon          string            `json:"icon"`             // "pry" (the Pry icon) or the path of an image in the project (its logo)
	Banner        string            `json:"banner"`           // one-line announcement
	Readme        string            `json:"readme"`           // primary markdown file (path override)
	DocsMode      string            `json:"docsMode"`         // tabs (every .md file, as tabs) | primary (only the primary file)
	Pinned        []string          `json:"pinned"`           // files pinned on the project page
	CustomCSS     string            `json:"customCss"`
	DefaultLane   string            `json:"defaultLane"`
	Hidden        []string          `json:"hidden"` // sections to hide: files, timeline, stats, readme, lanes, pulls, issues, forks
	Links         []Link            `json:"links"`
	Collaborators map[string]string `json:"collaborators"` // user -> read|write|admin
	Theme         string            `json:"theme"`         // auto | dark | light
	Density       string            `json:"density"`       // comfortable | compact
	Featured      bool              `json:"featured"`      // pinned to the top of the home page
	Editor        EditorPrefs       `json:"editor"`
	Archived      bool              `json:"archived"`
	ForkOf        string            `json:"forkOf,omitempty"` // the project this one was forked from (set by the server, never by a client)
	ForkedBy      string            `json:"forkedBy,omitempty"`
	Created       int64             `json:"created"`
	Updated       int64             `json:"updated"`
}

func (r *Repo) metaPath() string { return filepath.Join(r.Dir, "meta.json") }

func DefaultMeta(name string) *Meta {
	return &Meta{Name: name, Visibility: "private", DefaultLane: "main", Icon: "pry",
		Theme: "auto", Density: "comfortable", DocsMode: "tabs", Collaborators: map[string]string{},
		Editor: EditorPrefs{TabSize: 2, Lint: true}, Created: time.Now().Unix()}
}

func (r *Repo) GetMeta() (*Meta, error) {
	m := DefaultMeta(r.Cfg.Name)
	if b, err := os.ReadFile(r.metaPath()); err == nil {
		if err := json.Unmarshal(b, m); err != nil {
			return nil, err
		}
	}
	if !isLogoPath(m.Icon) { // "", "pry", or an old emoji icon: use the Pry icon
		m.Icon = "pry"
	}
	if m.Collaborators == nil {
		m.Collaborators = map[string]string{}
	}
	if m.Name == "" {
		m.Name = r.Cfg.Name
	}
	if m.Topics == nil {
		m.Topics = []string{}
	}
	if m.Pinned == nil {
		m.Pinned = []string{}
	}
	if m.Hidden == nil {
		m.Hidden = []string{}
	}
	if m.Links == nil {
		m.Links = []Link{}
	}
	return m, nil
}

var iconExts = map[string]bool{".png": true, ".jpg": true, ".jpeg": true, ".gif": true, ".webp": true, ".svg": true, ".ico": true}

func isLogoPath(p string) bool { return iconExts[strings.ToLower(path.Ext(p))] }

func (m *Meta) Validate() error {
	switch m.Visibility {
	case "public", "org", "private", "inherit":
	default:
		return errors.New("visibility must be public, org, private or inherit")
	}
	if m.Icon == "" {
		m.Icon = "pry"
	}
	if m.Icon != "pry" {
		p := path.Clean(strings.ReplaceAll(m.Icon, "\\", "/"))
		if strings.HasPrefix(p, "/") || p == ".." || strings.HasPrefix(p, "../") || len(p) > 200 || !isLogoPath(p) {
			return errors.New("icon must be pry, or the path of an image in the project (png, jpg, gif, webp, svg or ico)")
		}
		m.Icon = p
	}
	for u, role := range m.Collaborators {
		if role != "read" && role != "write" && role != "admin" {
			return fmt.Errorf("collaborator %s: role must be read, write or admin", u)
		}
	}
	if len(m.Description) > 500 || len(m.Banner) > 300 || len(m.CustomCSS) > 64<<10 || len(m.Topics) > 30 || len(m.Links) > 20 || len(m.Pinned) > 20 {
		return errors.New("a field is too long")
	}
	if m.Editor.TabSize < 1 || m.Editor.TabSize > 16 {
		m.Editor.TabSize = 2
	}
	switch m.Theme {
	case "auto", "dark", "light":
	default:
		m.Theme = "auto"
	}
	if m.Density != "compact" {
		m.Density = "comfortable"
	}
	if m.DocsMode != "primary" {
		m.DocsMode = "tabs"
	}
	for i := range m.Topics {
		m.Topics[i] = strings.ToLower(strings.TrimSpace(m.Topics[i]))
	}
	for _, l := range m.Links {
		if u := strings.ToLower(l.URL); !strings.HasPrefix(u, "https://") && !strings.HasPrefix(u, "http://") && !strings.HasPrefix(u, "mailto:") {
			return fmt.Errorf("link %q must start with http(s):// or mailto:", l.Label)
		}
	}
	if w := strings.ToLower(m.Website); m.Website != "" && !strings.HasPrefix(w, "https://") && !strings.HasPrefix(w, "http://") {
		return errors.New("website must start with http:// or https://")
	}
	return nil
}

func (r *Repo) SetMeta(m *Meta) error {
	if err := m.Validate(); err != nil {
		return err
	}
	m.Updated = time.Now().Unix()
	if m.Created == 0 {
		m.Created = m.Updated
	}
	b, _ := json.MarshalIndent(m, "", "  ")
	return atomicWrite(r.metaPath(), b)
}
