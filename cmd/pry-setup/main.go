//go:build windows

// pry-setup: the Windows installer. Double-click -> UAC prompt -> a wizard window.
// Silent mode: pry-setup.exe --silent --dir C:\Tools\Pry --mode local
package main

import (
	"embed"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"pry/internal/repo"
)

//go:embed ui
var uiFS embed.FS

type app struct {
	token    string
	port     int
	admin    bool
	run      *Run
	lastSeen time.Time
	seen     bool
	cfg      *Config
}

func msgBox(title, text string) {
	t, _ := syscall.UTF16PtrFromString(title)
	m, _ := syscall.UTF16PtrFromString(text)
	syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(m)), uintptr(unsafe.Pointer(t)), 0x40)
}

func main() {
	var (
		silent    = flag.Bool("silent", false, "install without the wizard")
		uninst    = flag.Bool("uninstall", false, "remove Pry (keeps your projects)")
		noElev    = flag.Bool("no-elevate", false, "don't ask for administrator rights")
		dir       = flag.String("dir", "", "install folder")
		mode      = flag.String("mode", "local", "local | org")
		orgURL    = flag.String("org-url", "", "your organization server URL")
		token     = flag.String("token", "", "organization access token")
		name      = flag.String("name", "", "your name")
		email     = flag.String("email", "", "your email")
		port      = flag.Int("port", 7777, "local server port")
		hub       = flag.String("hub", "", "local hub folder")
		noPath    = flag.Bool("no-path", false, "don't touch PATH")
		noStart   = flag.Bool("no-startmenu", false, "no Start menu shortcut")
		desktop   = flag.Bool("desktop", false, "add a desktop shortcut")
		noKit     = flag.Bool("no-kit", false, "skip the deployment kit (org mode)")
		userScope = flag.Bool("user", false, "install for the current user only (no admin rights)")
	)
	flag.Parse()

	if *silent || *uninst && *noElev {
		attachParentConsole()
	}
	admin := isAdmin()
	if !admin && !*noElev && !*userScope && !(*silent && *dir != "") {
		if err := relaunchElevated(os.Args[1:]); err != nil {
			msgBox("Pry setup", "Pry needs administrator rights to install for all users.\n\nRun this installer again and choose Yes on the Windows prompt, or run it from a terminal with --user for a per-user install.")
		}
		return
	}

	if *uninst {
		msg, err := uninstall(installedDir())
		if err != nil {
			if *silent || *noElev {
				fmt.Println("error:", err)
			} else {
				msgBox("Pry setup", err.Error())
			}
			os.Exit(1)
		}
		if *silent || *noElev {
			fmt.Println(msg)
		} else {
			msgBox("Pry setup", msg)
		}
		return
	}

	if *silent {
		c := &Config{Dir: *dir, AddPath: !*noPath, StartMenu: !*noStart, Desktop: *desktop, Name: *name, Email: *email,
			Mode: *mode, Port: *port, Hub: *hub, OrgURL: *orgURL, Token: *token, DeployKit: !*noKit, System: admin && !*userScope}
		if c.Dir == "" {
			c.Dir = defaultDir(c.System)
		}
		if err := c.normalize(); err != nil {
			fmt.Println("error:", err)
			os.Exit(1)
		}
		r := &Run{}
		steps := buildPlan(c)
		r.execute(steps)
		for _, s := range steps {
			fmt.Printf("[%s] %s  %s\n", s.Status, s.Title, s.Log)
		}
		if r.Failed {
			fmt.Println("error:", r.Error)
			os.Exit(1)
		}
		fmt.Println("Pry is installed. Open a NEW terminal and run: pry")
		return
	}

	a := &app{token: repo.RandID(16), admin: admin, run: &Run{}, lastSeen: time.Now()}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		msgBox("Pry setup", "Could not start the installer window: "+err.Error())
		return
	}
	a.port = ln.Addr().(*net.TCPAddr).Port
	srv := &http.Server{Handler: a.routes(), ReadHeaderTimeout: 10 * time.Second}
	go srv.Serve(ln)
	url := fmt.Sprintf("http://127.0.0.1:%d/?t=%s", a.port, a.token)
	if f := os.Getenv("PRY_SETUP_URL_FILE"); f != "" { // test hook: let automation drive the wizard
		os.WriteFile(f, []byte(url), 0o600)
	} else {
		a.openWindow(url)
	}

	// quit when the window is gone (and no install is mid-flight)
	for {
		time.Sleep(2 * time.Second)
		a.run.mu.Lock()
		busy := a.run.Started && !a.run.Done
		a.run.mu.Unlock()
		if !busy && time.Since(a.lastSeen) > 25*time.Second {
			return
		}
	}
}

func (a *app) openWindow(url string) {
	if exe, kind := findBrowser(); exe != "" {
		prof := filepath.Join(os.TempDir(), "pry-setup-window")
		args := []string{"--app=" + url, "--window-size=1120,780", "--user-data-dir=" + prof, "--no-first-run", "--no-default-browser-check", "--disable-sync"}
		if kind == "edge" {
			args = append(args, "--edge-skip-compat-layer-relaunch")
		}
		cmd := exec.Command(exe, args...)
		if cmd.Start() == nil {
			return
		}
	}
	openURL(url)
}

func (a *app) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("t") == a.token {
			http.SetCookie(w, &http.Cookie{Name: "st", Value: a.token, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode})
			http.Redirect(w, r, "/", http.StatusFound)
			return
		}
		if c, err := r.Cookie("st"); err != nil || c.Value != a.token {
			http.Error(w, "This installer window can only be opened by the installer itself.", http.StatusForbidden)
			return
		}
		a.touch()
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		page, _ := uiFS.ReadFile("ui/index.html")
		w.Write(page)
	})
	static := func(dir, ctype string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if c, err := r.Cookie("st"); err != nil || c.Value != a.token {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			b, err := uiFS.ReadFile("ui/" + dir + "/" + filepath.Base(r.PathValue("f")))
			if err != nil {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", ctype)
			w.Header().Set("Cache-Control", "max-age=86400")
			w.Write(b)
		}
	}
	mux.HandleFunc("GET /fonts/{f}", static("fonts", "font/woff2"))
	mux.HandleFunc("GET /assets/{f}", static("assets", "image/png"))
	api := func(h func(w http.ResponseWriter, r *http.Request) any) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			host, _, _ := net.SplitHostPort(r.Host)
			if c, err := r.Cookie("st"); host != "127.0.0.1" || err != nil || c.Value != a.token || r.Header.Get("X-Setup") != "1" {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			a.touch()
			out := h(w, r)
			if out == nil {
				return
			}
			w.Header().Set("Content-Type", "application/json")
			if e, ok := out.(error); ok {
				w.WriteHeader(http.StatusBadRequest)
				out = map[string]string{"error": e.Error()}
			}
			json.NewEncoder(w).Encode(out)
		}
	}
	readCfg := func(r *http.Request) (*Config, error) {
		c := &Config{}
		body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<16))
		if err := json.Unmarshal(body, c); err != nil {
			return nil, err
		}
		c.System = a.admin
		return c, c.normalize()
	}

	mux.HandleFunc("GET /api/ping", api(func(w http.ResponseWriter, r *http.Request) any { return map[string]bool{"ok": true} }))
	mux.HandleFunc("GET /api/info", api(func(w http.ResponseWriter, r *http.Request) any {
		user := os.Getenv("USERNAME")
		email, name := "", ""
		if out, err := exec.Command("git", "config", "--global", "user.email").Output(); err == nil {
			email = strings.TrimSpace(string(out))
		}
		if out, err := exec.Command("git", "config", "--global", "user.name").Output(); err == nil {
			name = strings.TrimSpace(string(out))
		}
		if name == "" {
			name = user
		}
		_, kind := findBrowser()
		_, hasEngine := payload.ReadFile("payload/pry.exe")
		return map[string]any{
			"version": version, "admin": a.admin, "defaultDir": defaultDir(a.admin), "name": name, "email": email,
			"existing": installedDir(), "hub": filepath.Join(userHome(), ".pry", "hub"), "browser": kind,
			"engine": hasEngine == nil, "home": userHome(), "orgDefault": strings.ToLower(strings.ReplaceAll(user, " ", "-")),
		}
	}))
	mux.HandleFunc("POST /api/browse", api(func(w http.ResponseWriter, r *http.Request) any {
		var in struct{ Start string }
		json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&in)
		p, _ := pickFolder(in.Start)
		return map[string]string{"path": p}
	}))
	mux.HandleFunc("POST /api/token", api(func(w http.ResponseWriter, r *http.Request) any {
		return map[string]string{"token": "pry_" + repo.RandID(20)}
	}))
	mux.HandleFunc("POST /api/check-org", api(func(w http.ResponseWriter, r *http.Request) any {
		var in struct{ URL, Token string }
		json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&in)
		in.URL = strings.TrimRight(strings.TrimSpace(in.URL), "/")
		mode, name, err := repo.Ping(in.URL)
		if err != nil {
			return err
		}
		if mode != "org" {
			return fmt.Errorf("that is a local-mode Pry server; deploy it with PRY_MODE=org")
		}
		res := map[string]any{"ok": true, "name": name}
		if in.Token != "" {
			req, _ := http.NewRequest("GET", in.URL+"/api/me", nil)
			req.Header.Set("Authorization", "Bearer "+in.Token)
			if resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req); err == nil {
				var me struct{ User *struct{ Name, Role string } }
				json.NewDecoder(resp.Body).Decode(&me)
				resp.Body.Close()
				if me.User != nil {
					res["user"], res["role"] = me.User.Name, me.User.Role
				} else {
					res["tokenOk"] = false
				}
			}
		}
		return res
	}))
	mux.HandleFunc("POST /api/plan", api(func(w http.ResponseWriter, r *http.Request) any {
		c, err := readCfg(r)
		if err != nil {
			return err
		}
		a.cfg = c
		return map[string]any{"steps": buildPlan(c), "dir": c.Dir}
	}))
	mux.HandleFunc("POST /api/install", api(func(w http.ResponseWriter, r *http.Request) any {
		c, err := readCfg(r)
		if err != nil {
			return err
		}
		a.run.mu.Lock()
		if a.run.Started {
			a.run.mu.Unlock()
			return fmt.Errorf("already installing")
		}
		a.run.Started = true
		a.run.mu.Unlock()
		a.cfg = c
		go a.run.execute(buildPlan(c))
		return map[string]bool{"started": true}
	}))
	mux.HandleFunc("GET /api/progress", api(func(w http.ResponseWriter, r *http.Request) any { return a.run.snapshot() }))
	mux.HandleFunc("POST /api/launch", api(func(w http.ResponseWriter, r *http.Request) any {
		var in struct{ What string }
		json.NewDecoder(io.LimitReader(r.Body, 1024)).Decode(&in)
		if a.cfg == nil {
			return fmt.Errorf("nothing installed yet")
		}
		env := append(os.Environ(), "Path="+a.cfg.Dir+";"+os.Getenv("Path"))
		var cmd *exec.Cmd
		switch in.What {
		case "terminal":
			cmd = exec.Command("cmd.exe", "/c", "start", "Pry", "cmd.exe", "/k", "pry help")
		case "home":
			cmd = exec.Command(filepath.Join(a.cfg.Dir, "pry.exe"), "server")
			cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
		default:
			return fmt.Errorf("unknown action")
		}
		cmd.Env = env
		if err := cmd.Start(); err != nil {
			return err
		}
		return map[string]bool{"ok": true}
	}))
	mux.HandleFunc("POST /api/quit", api(func(w http.ResponseWriter, r *http.Request) any {
		go func() { time.Sleep(200 * time.Millisecond); os.Exit(0) }()
		return map[string]bool{"ok": true}
	}))
	return mux
}

func (a *app) touch() { a.lastSeen, a.seen = time.Now(), true }
