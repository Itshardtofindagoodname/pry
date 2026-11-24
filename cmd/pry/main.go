// pry - local-first version control. Run `pry help`.
package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime/pprof"
	"sort"
	"strings"
	"time"

	"pry/internal/repo"
)

var version = "2.2.0"

// ---- global config (~/.pry/config.json) ----

type Global struct {
	Mode         string  `json:"mode"`   // local | org
	OrgURL       string  `json:"orgUrl"` // https://your-org.example.com
	Token        string  `json:"token"`
	Name         string  `json:"name"`
	Email        string  `json:"email"`
	Hub          string  `json:"hub"`              // folder where the local server keeps projects
	Port         int     `json:"port"`             // local server port
	UpdateSource string  `json:"updateSource"`     // where `pry --update` fetches binaries: a folder or an https:// address
	Deploy       *Deploy `json:"deploy,omitempty"` // the free deployment this computer is connected to (`pry connect`)
	damaged      bool    // config.json existed but could not be read: never written over
}

// Deploy is a connected deployment-free server and your token for it. The token is only ever sent to URL's host.
type Deploy struct {
	URL   string `json:"url"`
	Token string `json:"token"`
}

func pryHome() string {
	if h := os.Getenv("PRY_HOME"); h != "" {
		return h
	}
	h, _ := os.UserHomeDir()
	return filepath.Join(h, ".pry")
}

func loadGlobal() *Global {
	g := &Global{Mode: "local", Port: 7777}
	path := filepath.Join(pryHome(), "config.json")
	if b, err := os.ReadFile(path); err == nil && len(b) > 0 {
		if json.Unmarshal(b, g) != nil {
			// another pry may be writing it right now: look again before believing the file is damaged
			time.Sleep(80 * time.Millisecond)
			b, _ = os.ReadFile(path)
			if json.Unmarshal(b, g) != nil {
				g.damaged = true // never overwrite what we could not read: that would throw the saved connection away
			}
		}
	}
	// An earlier build of pry sealed the saved tokens with Windows' encryption. Older copies of pry cannot read that and
	// reported "no longer accepts your token", so the token is stored as plain text again (in a file only you can open).
	sealedBefore := strings.HasPrefix(g.Token, sealedPrefix) || (g.Deploy != nil && strings.HasPrefix(g.Deploy.Token, sealedPrefix))
	g.Token = opened(g.Token, "your saved token")
	if g.Deploy != nil {
		if g.Deploy.Token = opened(g.Deploy.Token, "your token for "+g.Deploy.URL); g.Deploy.Token == "" {
			g.Deploy = nil // it cannot be opened here: `pry connect <url> <token>` again
		}
	}
	if g.Mode != "org" {
		g.Mode = "local"
	}
	if g.Hub == "" {
		g.Hub = filepath.Join(pryHome(), "hub")
	}
	if g.Port == 0 {
		g.Port = 7777
	}
	if sealedBefore {
		g.save()
	}
	if g.Name == "" {
		g.Name = os.Getenv("USERNAME")
		if g.Name == "" {
			g.Name = os.Getenv("USER")
		}
	}
	return g
}

// save writes the config in one step (a temporary file, then a rename), so a pry reading it at the same moment never sees half of it.
func (g *Global) save() error {
	if g.damaged {
		return errors.New("your ~/.pry/config.json could not be read, so pry will not overwrite it. Fix or delete it, then try again")
	}
	os.MkdirAll(pryHome(), 0o700)
	b, _ := json.MarshalIndent(g, "", "  ")
	path := filepath.Join(pryHome(), "config.json")
	tmp := fmt.Sprintf("%s.%d.tmp", path, os.Getpid())
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return err
	}
	return nil
}

var glob *Global

// ---- command table ----

type command struct {
	name    string
	aliases []string
	group   string
	usage   string
	summary string
	run     func(args []string) error
}

var commands []*command

func reg(c *command) { commands = append(commands, c) }

func find(name string) *command {
	for _, c := range commands {
		if c.name == name {
			return c
		}
		for _, a := range c.aliases {
			if a == name {
				return c
			}
		}
	}
	return nil
}

func main() {
	initConsole()
	glob = loadGlobal()
	registerAll()
	args := os.Args[1:]
	if len(args) == 0 {
		printHelp()
		return
	}
	switch args[0] {
	case "-h", "--help", "help":
		if len(args) > 1 {
			if c := find(args[1]); c != nil {
				fmt.Printf("%s\n\n  pry %s\n\n", c.summary, c.usage)
				if len(c.aliases) > 0 {
					fmt.Printf("  also: pry %s\n", strings.Join(c.aliases, ", pry "))
				}
				return
			}
		}
		printHelp()
		return
	case "-v", "--version", "version":
		fmt.Println("pry " + version)
		return
	case "--update", "update":
		if err := cmdUpdate(); err != nil {
			fmt.Fprintln(os.Stderr, red("✖ ")+err.Error())
			os.Exit(1)
		}
		return
	}
	c := find(args[0])
	if c == nil {
		fmt.Fprintf(os.Stderr, "%s unknown command %q. %s\n", red("âœ–"), args[0], dim("try `pry help`"))
		if s := suggest(args[0]); s != "" {
			fmt.Fprintf(os.Stderr, "  did you mean %s?\n", bold("pry "+s))
		}
		os.Exit(2)
	}
	if pf := os.Getenv("PRY_CPUPROFILE"); pf != "" { // developer aid: PRY_CPUPROFILE=out.prof pry save ...
		if f, err := os.Create(pf); err == nil {
			pprof.StartCPUProfile(f)
			defer func() { pprof.StopCPUProfile(); f.Close() }()
		}
	}
	err := c.run(args[1:])
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			fmt.Printf("usage: pry %s\n", c.usage)
			return
		}
		fmt.Fprintln(os.Stderr, red("âœ– ")+err.Error())
		pprof.StopCPUProfile()
		os.Exit(1)
	}
}

func suggest(s string) string {
	best, bd := "", 3
	for _, c := range commands {
		names := append([]string{c.name}, c.aliases...)
		for _, n := range names {
			if d := lev(s, n); d < bd {
				best, bd = c.name, d
			}
		}
	}
	return best
}

func lev(a, b string) int {
	prev := make([]int, len(b)+1)
	for j := range prev {
		prev[j] = j
	}
	for i := 1; i <= len(a); i++ {
		cur := make([]int, len(b)+1)
		cur[0] = i
		for j := 1; j <= len(b); j++ {
			cost := 1
			if a[i-1] == b[j-1] {
				cost = 0
			}
			cur[j] = min(prev[j]+1, cur[j-1]+1, prev[j-1]+cost)
		}
		prev = cur
	}
	return prev[len(b)]
}

func printHelp() {
	fmt.Printf("\n  %s  %s\n  %s\n\n", bold(accent("â—† pry")), dim("v"+version), "Version control that lives on your machine. Faster, smaller, yours.")
	groups := []string{"Start", "Everyday", "Time & lanes", "Share", "Customize & team", "Care & feeding"}
	for _, g := range groups {
		fmt.Printf("  %s\n", bold(g))
		var cs []*command
		for _, c := range commands {
			if c.group == g {
				cs = append(cs, c)
			}
		}
		for _, c := range cs {
			fmt.Printf("    %-9s %s\n", accent(c.name), c.summary)
		}
		fmt.Println()
	}
	fmt.Printf("  %s\n    %-9s %s\n\n", bold("Update"), accent("--update"), "install the latest pry")
	fmt.Printf("  %s\n\n", dim("pry help <command> for usage - every command also accepts its git-style name (commit, branch, stash, checkout, merge, tag)"))
}

// ---- flag helpers ----

type fset struct {
	*flag.FlagSet
	pos []string
}

func newFS(name string) *fset {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	return &fset{FlagSet: fs}
}

// parse allows flags and positional arguments in any order.
func (f *fset) parse(args []string) error {
	for {
		if err := f.FlagSet.Parse(args); err != nil {
			return err
		}
		if f.NArg() == 0 {
			return nil
		}
		if f.Arg(0) == "--" {
			f.pos = append(f.pos, f.Args()[1:]...)
			return nil
		}
		f.pos = append(f.pos, f.Arg(0))
		args = f.Args()[1:]
	}
}

func (f *fset) set(name string) bool {
	found := false
	f.Visit(func(x *flag.Flag) {
		if x.Name == name {
			found = true
		}
	})
	return found
}

// ---- repo helpers ----

func needRepo() (*repo.Repo, error) {
	cwd, _ := os.Getwd()
	r, err := repo.Find(cwd)
	if err != nil {
		return nil, err
	}
	r.Author, r.Email = glob.Name, glob.Email
	return r, nil
}

var nameOK = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

func sanitizeName(s string) string {
	s = strings.Trim(nameOK.ReplaceAllString(s, "-"), "-._")
	if s == "" {
		s = "project"
	}
	if len(s) > 64 {
		s = s[:64]
	}
	return s
}

// relPaths turns user-supplied paths into repo-root-relative slash paths.
func relPaths(r *repo.Repo, in []string) ([]string, error) {
	cwd, _ := os.Getwd()
	var out []string
	for _, p := range in {
		abs := p
		if !filepath.IsAbs(abs) {
			abs = filepath.Join(cwd, p)
		}
		rel, err := filepath.Rel(r.Root, filepath.Clean(abs))
		if err != nil || strings.HasPrefix(rel, "..") {
			return nil, fmt.Errorf("%s is outside this project", p)
		}
		out = append(out, filepath.ToSlash(rel))
	}
	return out, nil
}

// ---- remote helpers ----

func remoteFor(r *repo.Repo, create bool) (repo.Backend, error) {
	spec := r.Cfg.Remote
	if spec == "" {
		return nil, errors.New("this project has no remote yet: `pry link <url>` (or re-run `pry init`)")
	}
	b, err := repo.OpenRemote(spec, tokenFor(spec), glob.Hub)
	if err != nil {
		return nil, err
	}
	if h, ok := b.(*repo.HTTPRemote); ok {
		_, err := h.Refs()
		var nf *repo.NotFoundError
		if errors.As(err, &nf) && create {
			if err := h.Create("private"); err != nil {
				return nil, err
			}
			fmt.Println(dim("  created project on " + h.Base))
		} else if err != nil {
			return nil, err
		}
	}
	return b, nil
}

func remoteURLFor(name string) string {
	if glob.Mode == "org" && glob.OrgURL != "" {
		return strings.TrimRight(glob.OrgURL, "/") + "/r/" + name
	}
	return "local:" + name
}

// ---- formatting ----

func human(n int64) string {
	f := float64(n)
	for _, u := range []string{"B", "KB", "MB", "GB", "TB"} {
		if f < 1024 || u == "TB" {
			if u == "B" {
				return fmt.Sprintf("%d B", n)
			}
			return fmt.Sprintf("%.1f %s", f, u)
		}
		f /= 1024
	}
	return ""
}

func ago(unix int64) string {
	d := time.Since(time.Unix(unix, 0))
	switch {
	case d < time.Minute:
		return "just now"
	case d < time.Hour:
		return fmt.Sprintf("%d min ago", int(d.Minutes()))
	case d < 48*time.Hour:
		return fmt.Sprintf("%d h ago", int(d.Hours()))
	case d < 60*24*time.Hour:
		return fmt.Sprintf("%d days ago", int(d.Hours()/24))
	}
	return time.Unix(unix, 0).Format("Jan 2, 2006")
}

func plural(n int, one, many string) string {
	if n == 1 {
		return fmt.Sprintf("%d %s", n, one)
	}
	return fmt.Sprintf("%d %s", n, many)
}

func sortedKeys[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
