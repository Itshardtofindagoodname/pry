package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"pry/internal/about"
	"pry/internal/repo"
)

func registerRemote() {
	reg(&command{"push", []string{"send"}, "Share", "push [--force] [--here] [--local] [--to name] [lane...]", "with a connected deployment: send ALL your projects and folders to it (--here: only this project; --local: your local hub only, never the link); otherwise send this project to its server", cmdPush})
	reg(&command{"pull", []string{"fetch", "bring"}, "Share", "pull [lane] [--deploy] [--force]", "bring the latest in and fold it into your lane (--deploy: from your connected link, e.g. edits made in the web app)", cmdPull})
	reg(&command{"link", []string{"remote"}, "Share", "link [url]", "show or change where this project syncs", cmdLink})
	reg(&command{"login", nil, "Share", "login [org-url] [token]", "sign in to your org server", cmdLogin})
	reg(&command{"whoami", nil, "Share", "whoami", "who pry thinks you are, and where it syncs", cmdWhoami})
	reg(&command{"about", nil, "Customize & team", "about [--description ..] [--topics a,b] [--css file] ... | about --detect", "edit the project's about page: text, look, pinned files, links (--detect refreshes .pryabout from the folder)", cmdAbout})
	reg(&command{"visibility", []string{"vis"}, "Customize & team", "visibility [public|org|private]", "who can see this project", cmdVisibility})
	reg(&command{"team", []string{"collab"}, "Customize & team", "team [add <user> [read|write|admin] | rm <user>]", "collaborators on this project", cmdTeam})
	reg(&command{"invite", nil, "Customize & team", "invite <user> [--owner]", "add a person to your organization and print their token", cmdInvite})
	reg(&command{"people", nil, "Customize & team", "people", "everyone in your organization", cmdPeople})
	reg(&command{"open", nil, "Customize & team", "open", "open this project in the browser", cmdOpen})
}

func closeBackend(b repo.Backend) {
	if r, ok := b.(*repo.Repo); ok {
		r.Close()
	}
}

func cmdPush(args []string) error {
	fs := newFS("push")
	all := fs.Bool("all", false, "")
	force := fs.Bool("force", false, "")
	to := fs.String("to", "", "")
	toDeploy := fs.Bool("deploy", false, "")
	here := fs.Bool("here", false, "")
	localOnly := fs.Bool("local", false, "") // your local hub only: never the connected link
	if err := fs.parse(args); err != nil {
		return err
	}
	// Connected to a deployment: `pry push` sends EVERYTHING in your local hub (and its folders), like the local server.
	// `--here` (or naming a project or lane) sends just the project you are in.
	if glob.Deploy != nil && !*localOnly && !*here && !*toDeploy && *to == "" && !inHTTPClone() && (len(fs.pos) == 0 || (len(fs.pos) == 1 && isDeployRoot(fs.pos[0]))) {
		return pushAll(*force)
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	// `pry push <url>` / `--to team/app` / `--deploy` send to a connected free deployment; the project's own
	// remote (the local hub) is left alone.
	addr, lanes := *to, fs.pos
	if len(lanes) > 0 && strings.Contains(lanes[0], "://") {
		addr, lanes = lanes[0], lanes[1:]
	}
	if *here && addr == "" && glob.Deploy != nil && !*localOnly { // --here: just this project, to the link
		addr = glob.Deploy.URL
	}
	if *toDeploy && addr == "" {
		addr = r.Cfg.Deploy
		if addr == "" {
			return errors.New("this project hasn't been sent to a deployment yet: pry push <url>")
		}
	}
	var b repo.Backend
	spec := ""
	if !*localOnly && (addr != "" || (r.Cfg.Deploy != "" && (r.Cfg.Remote == "" || strings.HasPrefix(r.Cfg.Remote, "local:")))) {
		if addr == "" {
			addr = r.Cfg.Deploy
		}
		var token string
		spec, token, err = resolveDeployTarget(r, addr)
		if err != nil {
			return err
		}
		if b, err = openDeploy(spec, token); err != nil {
			return err
		}
	} else if b, err = remoteFor(r, true); err != nil {
		return err
	}
	defer closeBackend(b)
	t0 := time.Now()
	res, err := r.Push(b, repo.PushOpts{Lanes: lanes, All: *all, Force: *force, Progress: func(s string) { fmt.Println(dim("  " + s)) }})
	if err != nil {
		return err
	}
	for _, l := range res.Lanes {
		fmt.Printf("%s %s\n", green("✔"), l)
	}
	dest := r.Cfg.Remote
	if spec != "" {
		dest = spec
		if r.Cfg.Deploy != spec {
			r.Cfg.Deploy = spec
			if err := r.SaveConfig(); err != nil {
				return err
			}
		}
	}
	fmt.Printf("  %s\n", dim(fmt.Sprintf("%d objects, %s of content, %.1fs → %s", res.Objects, human(res.Bytes), time.Since(t0).Seconds(), dest)))
	return nil
}

func cmdPull(args []string) error {
	fs := newFS("pull")
	force := fs.Bool("force", false, "")
	fromLink := fs.Bool("deploy", false, "") // bring in what was changed on the connected link (the web app)
	if err := fs.parse(args); err != nil {
		return err
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	lane, _, _ := r.Head()
	if len(fs.pos) > 0 {
		lane = fs.pos[0]
	}
	if lane == "" {
		return errors.New("you're off any lane; `pry pull <lane>`")
	}
	var b repo.Backend
	if *fromLink {
		spec, token, err := resolveDeployTarget(r, "")
		if err != nil {
			return err
		}
		h, err := repo.NewHTTPRemote(spec, token)
		if err != nil {
			return err
		}
		if _, err := h.Refs(); err != nil {
			var nf *repo.NotFoundError
			if errors.As(err, &nf) {
				return fmt.Errorf("%s isn't on your link yet: `pry push` first", r.Cfg.Name)
			}
			return err
		}
		b = h
	} else if b, err = remoteFor(r, false); err != nil {
		return err
	}
	defer closeBackend(b)
	res, err := r.Pull(b, lane, *force)
	if err != nil {
		return err
	}
	switch res.Status {
	case "uptodate":
		fmt.Println(dim("already up to date"))
	case "created":
		fmt.Printf("%s lane %s created from the remote at %s\n", green("✔"), accent(lane), yellow(res.ID.Short()))
	case "fast", "moved":
		fmt.Printf("%s caught up to %s\n", green("✔"), yellow(res.ID.Short()))
		if *fromLink {
			autoPush(r) // keep your local hub in step
		}
	case "joined":
		fmt.Printf("%s remote changes joined into your lane as %s\n", green("✔"), yellow(res.ID.Short()))
		autoPush(r)
	case "conflicts":
		fmt.Printf("%s pulled, with %s - fix these then `pry save`:\n", yellow("!"), plural(len(res.Conflicts), "conflict", "conflicts"))
		for _, c := range res.Conflicts {
			fmt.Println("   " + red(c))
		}
	}
	return nil
}

func cmdClone(args []string) error {
	fs := newFS("clone")
	if err := fs.parse(args); err != nil {
		return err
	}
	if len(fs.pos) == 0 {
		return errors.New("clone what? pry clone <name | https://host/r/name | local:name> [folder]")
	}
	spec := fs.pos[0]
	if !strings.Contains(spec, ":") && !strings.Contains(spec, "/") {
		spec = remoteURLFor(spec)
	}
	spec = deployShortcut(spec)
	name := sanitizeName(filepath.Base(strings.TrimSuffix(strings.TrimPrefix(spec, "local:"), "/")))
	dir := name
	if len(fs.pos) > 1 {
		dir = fs.pos[1]
	}
	if ents, err := os.ReadDir(dir); err == nil && len(ents) > 0 {
		return fmt.Errorf("%s isn't empty", dir)
	}
	b, err := repo.OpenRemote(spec, tokenFor(spec), glob.Hub)
	if err != nil {
		return err
	}
	defer closeBackend(b)
	if hr, ok := b.(*repo.Repo); ok && len(hr.Lanes()) == 0 {
		return fmt.Errorf("%q is empty or doesn't exist in your hub", name)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	r, err := repo.Init(dir, name)
	if err != nil {
		return err
	}
	defer r.Close()
	r.Author, r.Email = glob.Name, glob.Email
	r.Cfg.Remote = spec
	r.Cfg.AutoPush = strings.HasPrefix(spec, "local:")
	r.SaveConfig()
	t0 := time.Now()
	refs, err := r.FetchAll(b)
	if err != nil {
		return err
	}
	if len(refs.Lanes) == 0 {
		fmt.Println(yellow("!") + " the project is empty so far")
		return nil
	}
	lane := refs.Default
	if _, ok := refs.Lanes[lane]; !ok {
		lane = sortedKeys(refs.Lanes)[0]
	}
	r.SetHeadLane(lane)
	if err := r.Checkout(); err != nil {
		return err
	}
	st := r.S.Stats()
	fmt.Printf("%s cloned %s into %s on lane %s %s\n", green("✔"), bold(name), dir, accent(lane), dim(fmt.Sprintf("(%s on disk, %.1fs)", human(st.Stored), time.Since(t0).Seconds())))
	return nil
}

func cmdLink(args []string) error {
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	if len(args) == 0 {
		if r.Cfg.Remote == "" {
			fmt.Println(dim("not linked to anything yet - `pry link <url>`"))
		} else {
			fmt.Println(r.Cfg.Remote)
		}
		return nil
	}
	spec := args[0]
	if !strings.Contains(spec, ":") && !strings.Contains(spec, "/") {
		spec = remoteURLFor(spec)
	}
	if _, err := repo.OpenRemote(spec, tokenFor(spec), glob.Hub); err != nil {
		return err
	}
	r.Cfg.Remote = spec
	r.Cfg.AutoPush = strings.HasPrefix(spec, "local:")
	fmt.Printf("%s linked to %s\n", green("✔"), spec)
	return r.SaveConfig()
}

func api(method, path string, body any) (map[string]any, error) {
	if glob.OrgURL == "" {
		return nil, errors.New("no organization URL set (`pry login <url>`)")
	}
	return apiAt(glob.OrgURL, method, path, body)
}

func apiAt(base, method, path string, body any) (map[string]any, error) {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, strings.TrimRight(base, "/")+path, rd)
	req.Header.Set("X-Pry", "1")
	req.Header.Set("Content-Type", "application/json")
	if glob.Token != "" {
		req.Header.Set("Authorization", "Bearer "+glob.Token)
	}
	resp, err := repo.SafeClient(60 * time.Second).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var out map[string]any
	b, _ := io.ReadAll(resp.Body)
	json.Unmarshal(b, &out)
	if resp.StatusCode >= 300 {
		msg, _ := out["error"].(string)
		if msg == "" {
			msg = resp.Status
		}
		return nil, errors.New(msg)
	}
	return out, nil
}

func cmdLogin(args []string) error {
	fs := newFS("login")
	if err := fs.parse(args); err != nil {
		return err
	}
	url, token := glob.OrgURL, ""
	switch len(fs.pos) {
	case 1:
		if strings.HasPrefix(fs.pos[0], "http") {
			url = fs.pos[0]
		} else {
			token = fs.pos[0]
		}
	case 2:
		url, token = fs.pos[0], fs.pos[1]
	}
	if url == "" {
		return errors.New("which server? pry login https://your-org.example.com")
	}
	url = strings.TrimRight(url, "/")
	mode, orgName, err := repo.Ping(url)
	if err != nil {
		return err
	}
	if mode != "org" {
		return errors.New("that's a local pry server, not an organization server")
	}
	if token == "" {
		fmt.Printf("Paste your pry token for %s: ", bold(orgName))
		line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		token = strings.TrimSpace(line)
	}
	glob.OrgURL, glob.Token, glob.Mode = url, token, "org"
	me, err := api("GET", "/api/me", nil)
	if err != nil {
		return err
	}
	u, _ := me["user"].(map[string]any)
	if u == nil {
		glob.Token = ""
		return errors.New("that token isn't valid for " + url)
	}
	if err := glob.save(); err != nil {
		return err
	}
	fmt.Printf("%s signed in to %s as %s %s\n", green("✔"), bold(orgName), bold(fmt.Sprint(u["name"])), dim("("+fmt.Sprint(u["role"])+")"))
	fmt.Println(dim("  new projects will now sync to " + url))
	return nil
}

func cmdWhoami(args []string) error {
	fmt.Printf("%s %s <%s>\n", accent("◆"), bold(glob.Name), glob.Email)
	fmt.Printf("  mode    %s\n", glob.Mode)
	if glob.Mode == "org" {
		fmt.Printf("  server  %s\n", glob.OrgURL)
		if me, err := api("GET", "/api/me", nil); err != nil {
			fmt.Printf("  %s %v\n", red("token:"), err)
		} else if u, ok := me["user"].(map[string]any); ok {
			fmt.Printf("  account %s (%s)\n", u["name"], u["role"])
		} else {
			fmt.Println(yellow("  not signed in - `pry login`"))
		}
	} else {
		fmt.Printf("  hub     %s\n", glob.Hub)
	}
	return nil
}

func withMeta(change func(m *repo.Meta) error) (*repo.Meta, error) {
	r, err := needRepo()
	if err != nil {
		return nil, err
	}
	defer r.Close()
	b, err := remoteFor(r, true)
	if err != nil {
		return nil, err
	}
	defer closeBackend(b)
	m, err := b.GetMeta()
	if err != nil {
		return nil, err
	}
	if err := change(m); err != nil {
		return nil, err
	}
	if err := b.SetMeta(m); err != nil {
		return nil, err
	}
	return m, nil
}

func cmdVisibility(args []string) error {
	if len(args) == 0 {
		r, err := needRepo()
		if err != nil {
			return err
		}
		defer r.Close()
		b, err := remoteFor(r, false)
		if err != nil {
			return err
		}
		defer closeBackend(b)
		m, err := b.GetMeta()
		if err != nil {
			return err
		}
		fmt.Println(m.Visibility)
		return nil
	}
	v := args[0]
	if v != "public" && v != "org" && v != "private" {
		return errors.New("choose public (anyone), org (everyone you invited) or private (only the team)")
	}
	if _, err := withMeta(func(m *repo.Meta) error { m.Visibility = v; return nil }); err != nil {
		return err
	}
	fmt.Printf("%s project is now %s\n", green("✔"), bold(v))
	return nil
}

func cmdTeam(args []string) error {
	if len(args) == 0 {
		r, err := needRepo()
		if err != nil {
			return err
		}
		defer r.Close()
		b, err := remoteFor(r, false)
		if err != nil {
			return err
		}
		defer closeBackend(b)
		m, err := b.GetMeta()
		if err != nil {
			return err
		}
		if len(m.Collaborators) == 0 {
			fmt.Println(dim("just you so far - `pry team add <user> write`"))
		}
		for _, u := range sortedKeys(m.Collaborators) {
			fmt.Printf("  %-20s %s\n", u, accent(m.Collaborators[u]))
		}
		return nil
	}
	switch args[0] {
	case "add":
		if len(args) < 2 {
			return errors.New("pry team add <user> [read|write|admin]")
		}
		role := "write"
		if len(args) > 2 {
			role = args[2]
		}
		if _, err := withMeta(func(m *repo.Meta) error { m.Collaborators[args[1]] = role; return nil }); err != nil {
			return err
		}
		fmt.Printf("%s %s can now %s this project\n", green("✔"), bold(args[1]), role)
	case "rm", "remove":
		if len(args) < 2 {
			return errors.New("pry team rm <user>")
		}
		if _, err := withMeta(func(m *repo.Meta) error { delete(m.Collaborators, args[1]); return nil }); err != nil {
			return err
		}
		fmt.Printf("%s removed %s\n", green("✔"), args[1])
	default:
		return fmt.Errorf("unknown team action %q", args[0])
	}
	return nil
}

type multi []string

func (m *multi) String() string     { return strings.Join(*m, ",") }
func (m *multi) Set(s string) error { *m = append(*m, s); return nil }

func cmdAbout(args []string) error {
	fs := newFS("about")
	desc := fs.String("description", "", "")
	site := fs.String("website", "", "")
	topics := fs.String("topics", "", "")
	icon := fs.String("icon", "", "")
	banner := fs.String("banner", "", "")
	readme := fs.String("readme", "", "")
	docs := fs.String("docs", "", "")
	lic := fs.String("license", "", "")
	pin := fs.String("pin", "", "")
	css := fs.String("css", "", "")
	theme := fs.String("theme", "", "")
	density := fs.String("density", "", "")
	lane := fs.String("lane", "", "")
	hide := fs.String("hide", "", "")
	tab := fs.Int("tab-size", 0, "")
	archive := fs.Bool("archive", false, "")
	unarchive := fs.Bool("unarchive", false, "")
	detect := fs.Bool("detect", false, "")
	var links multi
	fs.Var(&links, "link", "")
	if err := fs.parse(args); err != nil {
		return err
	}
	if *detect || len(fs.pos) == 1 && fs.pos[0] == "detect" {
		other := len(fs.pos) > 1 || len(fs.pos) == 1 && fs.pos[0] != "detect"
		fs.Visit(func(f *flag.Flag) { other = other || f.Name != "detect" })
		if other {
			return errors.New("--detect works alone: it rewrites .pryabout from this folder")
		}
		r, err := needRepo()
		if err != nil {
			return err
		}
		defer r.Close()
		text := about.Generate(r.Root, r.Cfg.Name)
		if err := os.WriteFile(filepath.Join(r.Root, ".pryabout"), []byte(text), 0o644); err != nil {
			return err
		}
		fmt.Printf("%s refreshed .pryabout from this folder\n", green("✔"))
		for _, l := range strings.Split(strings.TrimSpace(text), "\n") {
			if strings.HasPrefix(l, "description:") || strings.HasPrefix(l, "tech:") {
				fmt.Printf("  %s\n", l)
			}
		}
		fmt.Println(dim("  saved with your next `pry save`"))
		return nil
	}
	if len(fs.pos) > 0 {
		return errors.New("unknown argument for `pry about`; try `pry about` for settings or `pry about --detect` to refresh .pryabout")
	}
	split := func(s string) []string {
		var out []string
		for _, p := range strings.Split(s, ",") {
			if p = strings.TrimSpace(p); p != "" {
				out = append(out, p)
			}
		}
		return out
	}
	touched := false
	fs.Visit(func(*flag.Flag) { touched = true })
	if !touched {
		r, err := needRepo()
		if err != nil {
			return err
		}
		defer r.Close()
		b, err := remoteFor(r, false)
		if err != nil {
			return err
		}
		defer closeBackend(b)
		m, err := b.GetMeta()
		if err != nil {
			return err
		}
		fmt.Printf("%s %s  %s\n", accent("◆"), bold(m.Name), dim("["+m.Visibility+"]"))
		row := func(k, v string) {
			if v != "" {
				fmt.Printf("  %-12s %s\n", dim(k), v)
			}
		}
		row("about", m.Description)
		row("website", m.Website)
		row("topics", strings.Join(m.Topics, ", "))
		row("license", m.License)
		row("banner", m.Banner)
		row("pinned", strings.Join(m.Pinned, ", "))
		row("readme", m.Readme)
		row("markdown", m.DocsMode)
		row("default lane", m.DefaultLane)
		row("hidden", strings.Join(m.Hidden, ", "))
		row("theme", m.Theme+" / "+m.Density)
		for _, l := range m.Links {
			row("link", l.Label+" → "+l.URL)
		}
		if m.Archived {
			row("status", "archived (read-only)")
		}
		fmt.Println(dim("\n  change with flags, e.g. pry about --description \"My app\" --topics go,cli"))
		return nil
	}
	_, err := withMeta(func(m *repo.Meta) error {
		if fs.set("description") {
			m.Description = *desc
		}
		if fs.set("website") {
			m.Website = *site
		}
		if fs.set("topics") {
			m.Topics = split(*topics)
		}
		if fs.set("icon") {
			m.Icon = *icon
		}
		if fs.set("banner") {
			m.Banner = *banner
		}
		if fs.set("readme") {
			m.Readme = *readme
		}
		if fs.set("docs") {
			if *docs != "tabs" && *docs != "primary" {
				return errors.New("--docs is tabs (every .md file as a tab) or primary (only the primary file)")
			}
			m.DocsMode = *docs
		}
		if fs.set("license") {
			m.License = *lic
		}
		if fs.set("pin") {
			m.Pinned = split(*pin)
		}
		if fs.set("css") {
			if *css == "" {
				m.CustomCSS = ""
			} else {
				b, err := os.ReadFile(*css)
				if err != nil {
					return err
				}
				m.CustomCSS = string(b)
			}
		}
		if fs.set("theme") {
			m.Theme = *theme
		}
		if fs.set("density") {
			m.Density = *density
		}
		if fs.set("lane") {
			m.DefaultLane = *lane
		}
		if fs.set("hide") {
			m.Hidden = split(*hide)
		}
		if fs.set("tab-size") {
			m.Editor.TabSize = *tab
		}
		if len(links) > 0 {
			m.Links = nil
			for _, l := range links {
				k, v, ok := strings.Cut(l, "=")
				if !ok {
					return fmt.Errorf("--link wants label=url, got %q", l)
				}
				m.Links = append(m.Links, repo.Link{Label: k, URL: v})
			}
		}
		if *archive {
			m.Archived = true
		}
		if *unarchive {
			m.Archived = false
		}
		return nil
	})
	if err != nil {
		return err
	}
	fmt.Println(green("✔") + " about page updated")
	return nil
}

func cmdInvite(args []string) error {
	fs := newFS("invite")
	owner := fs.Bool("owner", false, "")
	if err := fs.parse(args); err != nil {
		return err
	}
	if len(fs.pos) != 1 {
		return errors.New("pry invite <username> [--owner]")
	}
	role := "member"
	if *owner {
		role = "owner"
	}
	out, err := api("POST", "/api/users", map[string]string{"name": fs.pos[0], "role": role})
	if err != nil {
		return err
	}
	fmt.Printf("%s %s joined as %s\n", green("✔"), bold(fs.pos[0]), role)
	fmt.Printf("  token (shown once): %s\n", bold(fmt.Sprint(out["token"])))
	fmt.Printf("  they run:  %s\n", dim(fmt.Sprintf("pry login %s <token>", glob.OrgURL)))
	return nil
}

func cmdPeople(args []string) error {
	out, err := api("GET", "/api/org", nil)
	if err != nil {
		return err
	}
	us, _ := out["users"].([]any)
	for _, u := range us {
		m := u.(map[string]any)
		fmt.Printf("  %-20s %s\n", m["name"], accent(fmt.Sprint(m["role"])))
	}
	return nil
}

func projectURL(name string) string {
	if glob.Mode == "org" && glob.OrgURL != "" {
		return strings.TrimRight(glob.OrgURL, "/") + "/#/p/" + name
	}
	return fmt.Sprintf("http://localhost:%d/#/p/%s", glob.Port, name)
}

func cmdOpen(args []string) error {
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	u := projectURL(r.Cfg.Name)
	fmt.Println(u)
	if glob.Mode == "local" && !serverUp() {
		fmt.Println(dim("  (the local server isn't running - start it with `pry server`)"))
		return nil
	}
	return openBrowser(u)
}
