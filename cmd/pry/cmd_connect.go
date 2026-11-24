package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"pry/internal/repo"
)

func registerConnect() {
	reg(&command{"connect", nil, "Share", "connect [url] [token] [--signup name | --off]", "connect this computer to a free deployment, or check that it still works", cmdConnect})
	reg(&command{"folder", nil, "Customize & team", "folder new|show|list|add|rm|visibility|move|delete|trash|restore ...", "folders on a connected deployment: one list of people for many projects (pry folder visibility <you> public makes your whole account public)", cmdFolder})
	reg(&command{"repo", nil, "Customize & team", "repo new|show|add|rm|visibility|move|delete ...", "a project's access on a connected deployment", cmdRepoNode})
}

// callDeploy sends one JSON request to a deployment with the given token. It never follows redirects off-host,
// never reads more than 4 MB back, and returns the HTTP status next to the decoded body.
func callDeploy(base, token, method, path string, body any) (int, map[string]any, error) {
	if err := repo.SecureURL(base); err != nil {
		return 0, nil, err
	}
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, strings.TrimRight(base, "/")+path, rd)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("X-Pry", "1")
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := repo.SafeClient(60 * time.Second).Do(req)
	if err != nil {
		return 0, nil, fmt.Errorf("can't reach %s: %w", base, err)
	}
	defer resp.Body.Close()
	var out map[string]any
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	var anyBody any
	if json.Unmarshal(b, &anyBody) == nil {
		switch v := anyBody.(type) {
		case map[string]any:
			out = v
		case []any: // a list (the trash, the projects): handed back as {"items": [...]}
			out = map[string]any{"items": v}
		}
	}
	if resp.StatusCode >= 300 {
		msg, _ := out["error"].(string)
		if msg == "" {
			msg = resp.Status
		}
		return resp.StatusCode, out, errors.New(msg)
	}
	return resp.StatusCode, out, nil
}

// normalizeDeployURL turns "my-app.vercel.app" or "https://my-app.vercel.app/anything" into "https://my-app.vercel.app".
func normalizeDeployURL(in string) (string, error) {
	in = strings.TrimSpace(in)
	if in == "" {
		return "", errors.New("which deployment? pry connect https://your-app.vercel.app")
	}
	if !strings.Contains(in, "://") {
		host := in
		if i := strings.IndexAny(host, "/?#"); i >= 0 {
			host = host[:i]
		}
		h := host
		if i := strings.LastIndex(h, ":"); i >= 0 {
			h = h[:i]
		}
		if h == "localhost" || h == "127.0.0.1" {
			in = "http://" + in
		} else {
			in = "https://" + in
		}
	}
	u, err := url.Parse(in)
	if err != nil || u.Host == "" {
		return "", fmt.Errorf("%q is not a web address", in)
	}
	base := u.Scheme + "://" + u.Host
	if err := repo.SecureURL(base); err != nil {
		return "", err
	}
	return base, nil
}

// describeDeployErr turns a failed call into a message that says what to do next.
func describeDeployErr(status int, err error) string {
	switch status {
	case 0:
		return fmt.Sprintf("not reachable (%v)", err)
	case 401:
		return "your token isn't valid any more: `pry connect <url>` with a new token"
	case 402, 429, 503:
		return fmt.Sprintf("the deployment is paused, busy or over its free limit (%v): try again later, or look at its dashboard", err)
	}
	return err.Error()
}

func checkDeployment(base string) (*repo.PingInfo, error) {
	info, err := repo.Probe(base)
	if err != nil {
		var nf *repo.NotFoundError
		if errors.As(err, &nf) {
			return nil, fmt.Errorf("%s is not a pry deployment (nothing answered at /api/ping)", base)
		}
		return nil, fmt.Errorf("can't use %s: %v", base, err)
	}
	if !info.Free {
		return nil, fmt.Errorf("%s is a pry server, but not a free deployment: use `pry login %s` for that kind", base, base)
	}
	return info, nil
}

func cmdConnect(args []string) error {
	fs := newFS("connect")
	signup := fs.String("signup", "", "")
	off := fs.Bool("off", false, "") // forget the link: nothing is sent or fetched until you connect again
	if err := fs.parse(args); err != nil {
		return err
	}
	if *off {
		if glob.Deploy == nil {
			fmt.Println(dim("not connected to anything"))
			return nil
		}
		old := glob.Deploy.URL
		glob.Deploy = nil
		if err := glob.save(); err != nil {
			return err
		}
		fmt.Printf("%s disconnected from %s. Your projects there are untouched. To connect again you need your token: pry connect %s\n", green("✔"), old, old)
		return nil
	}
	if len(fs.pos) == 0 && *signup == "" {
		return connectStatus()
	}
	if len(fs.pos) == 0 {
		return errors.New("which deployment? pry connect https://your-app.vercel.app --signup yourname")
	}
	base, err := normalizeDeployURL(fs.pos[0])
	if err != nil {
		return err
	}
	info, err := checkDeployment(base)
	if err != nil {
		return err
	}
	token, fresh := "", false
	switch {
	case *signup != "":
		if !info.Signup {
			return errors.New("this deployment is closed to new accounts: ask its owner for an invite, or sign in with your token")
		}
		code, out, err := callDeploy(base, "", "POST", "/api/signup", map[string]string{"name": *signup})
		if err != nil {
			return fmt.Errorf("couldn't create the account: %s", describeDeployErr(code, err))
		}
		token, _ = out["token"].(string)
		fresh = true
	case len(fs.pos) > 1:
		token = fs.pos[1]
	case glob.Deploy != nil && glob.Deploy.URL == base:
		token = glob.Deploy.Token
	case os.Getenv("PRY_TOKEN") != "":
		token = os.Getenv("PRY_TOKEN")
	default:
		fmt.Printf("Paste your access token for %s: ", bold(info.Name))
		line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		token = strings.TrimSpace(line)
	}
	if token == "" {
		return errors.New("no token given")
	}
	code, out, err := callDeploy(base, token, "GET", "/api/me", nil)
	if err != nil {
		if fresh {
			// the account exists but we couldn't confirm it: don't lose the one-time token
			fmt.Printf("  Your new token (shown once): %s\n", token)
		}
		return errors.New(describeDeployErr(code, err))
	}
	u, _ := out["user"].(map[string]any)
	if u == nil {
		return errors.New("that token isn't valid for " + base)
	}
	prev := glob.Deploy
	glob.Deploy = &Deploy{URL: base, Token: token}
	if err := glob.save(); err != nil {
		glob.Deploy = prev
		if fresh {
			fmt.Printf("  Your new token (shown once): %s\n", token)
		}
		return err
	}
	fmt.Printf("%s connected to %s as %s\n", green("✔"), bold(info.Name), bold(fmt.Sprint(u["name"])))
	if fresh {
		fmt.Printf("\n  Your access token (shown once; it is your password here, save it now in a password manager):\n\n    %s\n\n", token)
	}
	fmt.Println(dim("  send a project with: pry push " + base))
	return nil
}

func connectStatus() error {
	if glob.Deploy == nil {
		return errors.New("not connected yet: pry connect https://your-app.vercel.app")
	}
	d := glob.Deploy
	info, err := repo.Probe(d.URL)
	if err != nil {
		var nf *repo.NotFoundError
		if errors.As(err, &nf) {
			return fmt.Errorf("%s is no longer a pry deployment. Point at the right one with: pry connect <new-url>", d.URL)
		}
		return fmt.Errorf("%s is not reachable (%v). If it moved: pry connect <new-url>", d.URL, err)
	}
	if !info.Free {
		return fmt.Errorf("%s changed and is not a free deployment any more: pry connect <new-url>", d.URL)
	}
	code, out, err := callDeploy(d.URL, d.Token, "GET", "/api/me", nil)
	if err != nil {
		return fmt.Errorf("%s: %s", d.URL, describeDeployErr(code, err))
	}
	u, _ := out["user"].(map[string]any)
	if u == nil {
		return fmt.Errorf("%s no longer accepts your token: pry connect %s <token>", d.URL, d.URL)
	}
	fmt.Printf("%s connected to %s as %s %s\n", green("✔"), bold(info.Name), bold(fmt.Sprint(u["name"])), dim(d.URL))
	return nil
}

// ---- deployment targets for `pry push` ----

// deployUser is your account name on the deployment: projects there are addressed as <you>/<project>.
func deployUser(d *Deploy) (string, error) {
	code, out, err := callDeploy(d.URL, d.Token, "GET", "/api/me", nil)
	if err != nil {
		return "", errors.New(describeDeployErr(code, err))
	}
	if u, ok := out["user"].(map[string]any); ok {
		if n, _ := u["name"].(string); n != "" {
			return n, nil
		}
	}
	return "", errors.New("your token isn't valid any more: pry connect " + d.URL + " <token>")
}

// isDeployRoot reports whether addr is the connected deployment itself (https://host, no project).
func isDeployRoot(addr string) bool {
	if glob.Deploy == nil || !strings.Contains(addr, "://") {
		return false
	}
	u, err := url.Parse(strings.TrimRight(addr, "/"))
	du, _ := url.Parse(glob.Deploy.URL)
	return err == nil && du != nil && u.Host == du.Host && u.Scheme == du.Scheme && (u.Path == "" || u.Path == "/")
}

// resolveDeployTarget turns what the user typed into (remote spec, token): a project name, or
// https://host/r/<name>. Project names are flat, like on the local server. The saved token is only ever used for the
// connected deployment's own host.
func resolveDeployTarget(r *repo.Repo, addr string) (spec, token string, err error) {
	d := glob.Deploy
	if d == nil {
		return "", "", errors.New("connect first: pry connect https://your-app.netlify.app")
	}
	du, _ := url.Parse(d.URL)
	name := strings.Trim(addr, "/")
	if strings.Contains(addr, "://") {
		u, perr := url.Parse(strings.TrimRight(addr, "/"))
		if perr != nil || u.Host == "" {
			return "", "", fmt.Errorf("%q is not a valid address", addr)
		}
		if u.Host != du.Host || u.Scheme != du.Scheme {
			return "", "", fmt.Errorf("%s is not your connected deployment (%s): run `pry connect %s` first", addr, d.URL, u.Scheme+"://"+u.Host)
		}
		name = ""
		if strings.HasPrefix(u.Path, "/r/") {
			name = strings.TrimPrefix(u.Path, "/r/")
		} else if u.Path != "" && u.Path != "/" {
			return "", "", fmt.Errorf("%q: project addresses look like %s/r/<project>", addr, d.URL)
		}
	}
	if name == "" {
		name = sanitizeName(r.Cfg.Name)
	}
	if !strings.Contains(name, "/") { // just a name: it is yours
		me, err := deployUser(d)
		if err != nil {
			return "", "", err
		}
		name = me + "/" + name
	}
	if err := repo.ValidName(name); err != nil || strings.Count(name, "/") != 1 {
		return "", "", errors.New("a project is addressed as <owner>/<name>")
	}
	return d.URL + "/r/" + name, d.Token, nil
}

// openDeploy opens the project on the deployment, creating it (private) when it doesn't exist yet.
func openDeploy(spec, token string) (repo.Backend, error) {
	h, err := repo.NewHTTPRemote(spec, token)
	if err != nil {
		return nil, err
	}
	if _, err := h.Refs(); err != nil {
		var nf *repo.NotFoundError
		if !errors.As(err, &nf) {
			return nil, err
		}
		if err := h.Create("inherit"); err != nil {
			return nil, err
		}
		if _, err := h.Refs(); err != nil {
			return nil, fmt.Errorf("couldn't create %s (you may not have write access to its folder)", h.Name)
		}
		fmt.Println(dim("  created " + h.Name + " on " + h.Base))
	}
	return h, nil
}

// tokenFor picks the token to send to a remote. The connected deployment's token goes only to that deployment
// (same scheme and host); everything else gets the org-server token, as before.
func tokenFor(spec string) string {
	if glob.Deploy != nil {
		if du, err := url.Parse(glob.Deploy.URL); err == nil {
			if u, err := url.Parse(spec); err == nil && u.Host == du.Host && u.Scheme == du.Scheme {
				return glob.Deploy.Token
			}
		}
	}
	return glob.Token
}

var shortAddr = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9][A-Za-z0-9._-]*)+$`)

// deployShortcut lets `pry clone team/app` mean the connected deployment's team/app, unless a folder by that
// name exists on this computer.
func deployShortcut(spec string) string {
	if glob.Deploy == nil || !shortAddr.MatchString(spec) {
		return spec
	}
	if _, err := os.Stat(spec); err == nil {
		return spec
	}
	return glob.Deploy.URL + "/r/" + spec
}
