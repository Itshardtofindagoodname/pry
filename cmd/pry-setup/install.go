//go:build windows

package main

import (
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/windows/registry"
)

//go:embed all:payload
var payload embed.FS

const version = "2.2.0"

type Config struct {
	Dir       string `json:"dir"`
	AddPath   bool   `json:"addPath"`
	StartMenu bool   `json:"startMenu"`
	Desktop   bool   `json:"desktop"`
	Name      string `json:"name"`
	Email     string `json:"email"`
	Mode      string `json:"mode"` // local | org
	Port      int    `json:"port"`
	Hub       string `json:"hub"`
	OrgURL    string `json:"orgUrl"`
	Token     string `json:"token"`
	DeployKit bool   `json:"deployKit"`
	System    bool   `json:"-"`
}

type Step struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Why    string `json:"why"`
	Cmd    string `json:"cmd"`
	Status string `json:"status"` // todo | running | done | failed | skipped
	Log    string `json:"log"`
	run    func() (string, error)
}

var nameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

func userHome() string { h, _ := os.UserHomeDir(); return h }

func defaultDir(admin bool) string {
	if admin {
		return filepath.Join(os.Getenv("ProgramFiles"), "Pry")
	}
	return filepath.Join(os.Getenv("LOCALAPPDATA"), "Programs", "Pry")
}

func (c *Config) normalize() error {
	c.Dir = filepath.Clean(strings.TrimSpace(c.Dir))
	if !filepath.IsAbs(c.Dir) || filepath.Dir(c.Dir) == c.Dir {
		return errors.New("choose a full folder path such as C:\\Program Files\\Pry (not a drive root)")
	}
	if strings.Contains(c.Dir, "..") || strings.ContainsAny(c.Dir, `;"<>|*?`) {
		return errors.New("that folder name contains characters Windows PATH cannot hold")
	}
	if c.Mode != "org" {
		c.Mode = "local"
	}
	if c.Port < 1 || c.Port > 65535 {
		c.Port = 7777
	}
	if strings.TrimSpace(c.Hub) == "" {
		c.Hub = filepath.Join(userHome(), ".pry", "hub")
	}
	c.Name, c.Email = strings.TrimSpace(c.Name), strings.TrimSpace(c.Email)
	if c.Name == "" {
		c.Name = os.Getenv("USERNAME")
	}
	if c.Mode == "org" {
		c.OrgURL = strings.TrimRight(strings.TrimSpace(c.OrgURL), "/")
		if c.OrgURL != "" && !strings.HasPrefix(c.OrgURL, "https://") && !strings.HasPrefix(c.OrgURL, "http://") {
			return errors.New("the organization URL must start with https://")
		}
	}
	return nil
}

func adminUser(c *Config) string {
	n := nameRe.FindString(strings.ReplaceAll(c.Name, " ", "-"))
	if n == "" {
		return "admin"
	}
	return strings.ToLower(n)
}

// buildPlan lists every step with its explanation and the equivalent shell command.
func buildPlan(c *Config) []*Step {
	scope := "your user account"
	pathHive := `HKCU\Environment`
	if c.System {
		scope, pathHive = "every user on this PC", `HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment`
	}
	cfgPath := filepath.Join(userHome(), ".pry", "config.json")
	var steps []*Step
	add := func(id, title, why, cmd string, run func() (string, error)) {
		steps = append(steps, &Step{ID: id, Title: title, Why: why, Cmd: cmd, Status: "todo", run: run})
	}

	add("dir", "Create the install folder",
		"Pry is a single program. It gets its own folder so it is easy to find, update or remove.",
		fmt.Sprintf(`mkdir "%s"`, c.Dir), func() (string, error) {
			return c.Dir, os.MkdirAll(c.Dir, 0o755)
		})

	add("copy", "Copy the pry engine",
		"pry.exe is the whole tool: the command line, the compressed storage engine and the web server. A copy of this installer is kept beside it so Windows can uninstall Pry later.",
		fmt.Sprintf(`copy pry.exe "%s"`, filepath.Join(c.Dir, "pry.exe")), func() (string, error) { return installFiles(c) })

	if c.AddPath {
		add("path", "Make the `pry` command available in every terminal",
			fmt.Sprintf("Adds the install folder to PATH for %s. Terminals opened after this step will recognise `pry`; ones already open will not.", scope),
			fmt.Sprintf(`setx Path "%%Path%%;%s"   (registry: %s)`, c.Dir, pathHive),
			func() (string, error) { return "added " + c.Dir, addToPath(c.Dir, c.System) })
	}

	home := userHome()
	cfgJSON := configJSON(c, true)
	add("config", "Save your settings",
		"Your name and email go on every moment you save. The mode decides where `pry push` and `pry server` point. You can change any of this later with `pry config`.",
		fmt.Sprintf("write %s\n%s", cfgPath, cfgJSON), func() (string, error) { return writeUserConfig(c) })

	if c.Mode == "local" {
		add("hub", "Create your local hub",
			"The hub is a folder where Pry keeps a second, browsable copy of every project you save. `pry server` shows it as a homepage at http://localhost:"+fmt.Sprint(c.Port)+". Nothing leaves your computer.",
			fmt.Sprintf(`mkdir "%s"`, c.Hub), func() (string, error) { return c.Hub, os.MkdirAll(c.Hub, 0o755) })
	}
	if c.DeployKit {
		kit := filepath.Join(c.Dir, "deployment")
		add("kit", "Unpack the deployment kit",
			"This folder is what you upload to a hosting service to run your own Pry server. It already contains a Dockerfile, ready-made configs for Fly.io, Render, Railway and Docker, and a .env file holding your admin token.",
			fmt.Sprintf(`extract deployment kit -> "%s"`, kit), func() (string, error) { return writeKit(c) })
	}

	if c.StartMenu || c.Desktop {
		add("lnk", "Add shortcuts",
			"A \"Pry Home\" shortcut that opens your projects page (runs `pry server`).",
			`create shortcut: pry.exe server`, func() (string, error) { return makeShortcuts(c) })
	}

	add("reg", "Register with Windows",
		"Lists Pry under Settings â†’ Apps so you can uninstall it like any other program. Your projects and history are never touched by an uninstall.",
		fmt.Sprintf(`reg add %s`, uninstKey), func() (string, error) {
			return "registered", registerUninstall(c.Dir, c.System, version, 20*1024)
		})

	add("verify", "Check that it works",
		"Runs `pry version` from the new location to make sure the installed program starts.",
		fmt.Sprintf(`"%s" version`, filepath.Join(c.Dir, "pry.exe")), func() (string, error) {
			out, err := exec.Command(filepath.Join(c.Dir, "pry.exe"), "version").CombinedOutput()
			return strings.TrimSpace(string(out)), err
		})
	_ = home
	return steps
}

func configJSON(c *Config, mask bool) string {
	tok := c.Token
	if mask && tok != "" {
		tok = tok[:min(8, len(tok))] + "â€¦"
	}
	m := map[string]any{"mode": c.Mode, "name": c.Name, "email": c.Email, "hub": c.Hub, "port": c.Port}
	if c.Mode == "org" {
		m["orgUrl"] = c.OrgURL
		if tok != "" {
			m["token"] = tok
		}
	}
	b, _ := json.MarshalIndent(m, "", "  ")
	return string(b)
}

func installFiles(c *Config) (string, error) {
	data, err := payload.ReadFile("payload/pry.exe")
	if err != nil {
		return "", errors.New("this installer was built without the pry engine")
	}
	dst := filepath.Join(c.Dir, "pry.exe")
	if err := replaceFile(dst, data, 0o755); err != nil {
		return "", err
	}
	if self, err := os.Executable(); err == nil {
		if b, err := os.ReadFile(self); err == nil {
			replaceFile(filepath.Join(c.Dir, "pry-setup.exe"), b, 0o755)
		}
	}
	return fmt.Sprintf("%s (%.1f MB)", dst, float64(len(data))/1048576), nil
}

// replaceFile writes atomically and moves a locked, running exe out of the way first.
func replaceFile(dst string, data []byte, mode os.FileMode) error {
	tmp := dst + ".new"
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	if _, err := os.Stat(dst); err == nil {
		old := dst + ".old"
		os.Remove(old)
		if err := os.Rename(dst, old); err != nil {
			os.Remove(tmp)
			return fmt.Errorf("can't replace %s - is pry still running? (%v)", filepath.Base(dst), err)
		}
		defer os.Remove(old)
	}
	return os.Rename(tmp, dst)
}

func writeUserConfig(c *Config) (string, error) {
	dir := filepath.Join(userHome(), ".pry")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	p := filepath.Join(dir, "config.json")
	cur := map[string]any{}
	if b, err := os.ReadFile(p); err == nil {
		json.Unmarshal(b, &cur)
	}
	cur["mode"], cur["name"], cur["email"], cur["hub"], cur["port"] = c.Mode, c.Name, c.Email, c.Hub, c.Port
	// If setup runs from a folder that holds a full build, `pry --update` can read new builds from it. Never overwrites your own setting.
	if cur["updateSource"] == nil || cur["updateSource"] == "" {
		if self, err := os.Executable(); err == nil {
			d := filepath.Dir(self)
			_, e1 := os.Stat(filepath.Join(d, "pry.exe"))
			_, e2 := os.Stat(filepath.Join(d, "pry-linux-amd64"))
			if e1 == nil && e2 == nil {
				cur["updateSource"] = d
			}
		}
	}
	if c.Mode == "org" {
		cur["orgUrl"] = c.OrgURL
		if c.Token != "" {
			cur["token"] = c.Token
		}
	}
	b, _ := json.MarshalIndent(cur, "", "  ")
	return p, os.WriteFile(p, b, 0o600)
}

func writeKit(c *Config) (string, error) {
	root := filepath.Join(c.Dir, "deployment")
	err := fs.WalkDir(payload, "payload/deployment", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel := strings.TrimPrefix(strings.TrimPrefix(p, "payload/deployment"), "/")
		dst := filepath.Join(root, filepath.FromSlash(rel))
		if d.IsDir() {
			return os.MkdirAll(dst, 0o755)
		}
		b, err := payload.ReadFile(p)
		if err != nil {
			return err
		}
		return os.WriteFile(dst, b, 0o644)
	})
	if err != nil {
		return "", err
	}
	if b, err := payload.ReadFile("payload/pry-linux-amd64"); err == nil {
		if err := os.WriteFile(filepath.Join(root, "pry-linux-amd64"), b, 0o755); err != nil {
			return "", err
		}
	}
	env := fmt.Sprintf("# Secrets for your Pry server. Keep this file private; never upload it to a public place.\nPRY_ADMIN_USER=%s\nPRY_ADMIN_TOKEN=%s\nPRY_ORG_NAME=%s\n", adminUser(c), c.Token, orgNameFrom(c))
	if err := os.WriteFile(filepath.Join(root, ".env"), []byte(env), 0o600); err != nil {
		return "", err
	}
	return root, nil
}

func orgNameFrom(c *Config) string {
	if c.Name != "" {
		return c.Name + "'s Pry"
	}
	return "My Pry"
}

func shortcutDirs(c *Config) (start, desk string) {
	if c.System {
		return filepath.Join(os.Getenv("ProgramData"), `Microsoft\Windows\Start Menu\Programs`), filepath.Join(os.Getenv("PUBLIC"), "Desktop")
	}
	return filepath.Join(os.Getenv("APPDATA"), `Microsoft\Windows\Start Menu\Programs`), filepath.Join(userHome(), "Desktop")
}

func makeShortcuts(c *Config) (string, error) {
	start, desk := shortcutDirs(c)
	exe := filepath.Join(c.Dir, "pry.exe")
	var made []string
	if c.StartMenu {
		l := filepath.Join(start, "Pry Home.lnk")
		if err := makeShortcut(l, exe, "server", userHome(), "Open your Pry projects"); err != nil {
			return "", err
		}
		made = append(made, l)
	}
	if c.Desktop {
		l := filepath.Join(desk, "Pry Home.lnk")
		if err := makeShortcut(l, exe, "server", userHome(), "Open your Pry projects"); err != nil {
			return "", err
		}
		made = append(made, l)
	}
	return strings.Join(made, ", "), nil
}

// ---- installer state shared with the UI ----

type Run struct {
	mu      sync.Mutex
	Steps   []*Step
	Done    bool
	Failed  bool
	Error   string
	Started bool
}

func (r *Run) snapshot() map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	return map[string]any{"steps": r.Steps, "done": r.Done, "failed": r.Failed, "error": r.Error, "started": r.Started}
}

func (r *Run) execute(steps []*Step) {
	r.mu.Lock()
	r.Steps, r.Started = steps, true
	r.mu.Unlock()
	for _, s := range steps {
		r.mu.Lock()
		s.Status = "running"
		r.mu.Unlock()
		time.Sleep(250 * time.Millisecond) // lets the UI show each step as it happens
		log, err := s.run()
		r.mu.Lock()
		s.Log = log
		if err != nil {
			s.Status, s.Log = "failed", err.Error()
			r.Failed, r.Done, r.Error = true, true, fmt.Sprintf("%s: %v", s.Title, err)
			r.mu.Unlock()
			return
		}
		s.Status = "done"
		r.mu.Unlock()
	}
	r.mu.Lock()
	r.Done = true
	r.mu.Unlock()
}

// ---- uninstall ----

func installedDir() string {
	for _, root := range []registry.Key{registry.LOCAL_MACHINE, registry.CURRENT_USER} {
		if k, err := registry.OpenKey(root, uninstKey, registry.QUERY_VALUE); err == nil {
			v, _, err := k.GetStringValue("InstallLocation")
			k.Close()
			if err == nil && v != "" {
				return v
			}
		}
	}
	return ""
}

func uninstall(dir string) (string, error) {
	if dir == "" {
		return "", errors.New("Pry doesn't appear to be installed")
	}
	removeFromPath(dir, true)
	removeFromPath(dir, false)
	unregisterUninstall()
	for _, c := range []*Config{{System: true}, {System: false}} {
		s, d := shortcutDirs(c)
		os.Remove(filepath.Join(s, "Pry Home.lnk"))
		os.Remove(filepath.Join(d, "Pry Home.lnk"))
	}
	// the running exe can't delete itself: hand the folder to a short-lived helper
	cmd := exec.Command("cmd.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CmdLine: fmt.Sprintf(`cmd.exe /D /S /C "ping -n 3 127.0.0.1 >nul & rmdir /s /q "%s""`, dir), CreationFlags: 0x00000008 | 0x00000200}
	if err := cmd.Start(); err != nil {
		return "", err
	}
	return "Pry was removed. Your projects, history and ~/.pry settings were kept.", nil
}

var _ = path.Join
