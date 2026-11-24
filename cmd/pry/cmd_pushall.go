package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"pry/internal/repo"
)

// pushAll sends everything in your local hub to the connected deployment: every project (all its lanes and marks),
// its settings, and the folders they sit in, so the deployment ends up organised exactly like your local server.
func pushAll(force bool) error {
	d := glob.Deploy
	if d == nil {
		return errors.New("connect first: pry connect https://your-app.netlify.app")
	}
	names := hubProjects()
	if len(names) == 0 {
		return errors.New("no projects in your local hub yet: `pry init` and `pry save` in a project folder first")
	}
	localFolders := hubFolders()
	me, err := deployUser(d)
	if err != nil {
		return err
	}
	fmt.Printf("sending %d project%s to %s\n", len(names), map[bool]string{true: "", false: "s"}[len(names) == 1], bold(d.URL))
	var failed []string
	t0 := time.Now()
	for _, name := range names {
		if err := pushOne(d, me, name, localFolders, force); err != nil {
			fmt.Printf("%s %s: %v\n", red("✖"), name, err)
			failed = append(failed, name)
		}
	}
	if len(failed) > 0 {
		return fmt.Errorf("%d of %d projects did not go up: %s", len(failed), len(names), strings.Join(failed, ", "))
	}
	fmt.Printf("%s all %d done %s\n", green("✔"), len(names), dim(fmt.Sprintf("(%.1fs)", time.Since(t0).Seconds())))
	if err := syncProfile(d, me); err != nil { // your page and activity graph there; never fails the push
		fmt.Printf("%s couldn't link your profile: %v\n", dim("·"), err)
	}
	return nil
}

// hubProjects lists the project names in the local hub.
func hubProjects() []string {
	ents, _ := os.ReadDir(filepath.Join(glob.Hub, "repos"))
	var out []string
	for _, e := range ents {
		if n := strings.TrimSuffix(e.Name(), ".pry"); e.IsDir() && n != e.Name() {
			out = append(out, n)
		}
	}
	sort.Strings(out)
	return out
}

// hubFolders reads the folders you made on the local server (visibility by lowercase path).
func hubFolders() map[string]string {
	out := map[string]string{}
	b, err := os.ReadFile(filepath.Join(glob.Hub, "server.json"))
	if err != nil {
		return out
	}
	var cfg struct {
		Folders map[string]struct{ Path, Visibility string } `json:"folders"`
	}
	if json.Unmarshal(b, &cfg) == nil {
		for k, f := range cfg.Folders {
			out[k] = f.Visibility
		}
	}
	return out
}

func pushOne(d *Deploy, me, name string, folders map[string]string, force bool) error {
	r, err := repo.OpenBare(repo.HubRepoDir(glob.Hub, name))
	if err != nil {
		return err
	}
	defer r.Close()
	meta, _ := r.GetMeta()
	spec := d.URL + "/r/" + me + "/" + name // projects are addressed as <you>/<name>
	h, err := repo.NewHTTPRemote(spec, d.Token)
	if err != nil {
		return err
	}
	if _, err := h.Refs(); err != nil {
		var nf *repo.NotFoundError
		if !errors.As(err, &nf) {
			return err
		}
		vis := "private"
		if meta != nil && meta.Visibility == "public" && meta.Folder == "" {
			vis = "public"
		}
		if err := h.Create(vis); err != nil {
			return err
		}
		if _, err := h.Refs(); err != nil {
			return fmt.Errorf("could not create it on the deployment (is the name taken by someone else?)")
		}
	}
	res, err := r.Push(h, repo.PushOpts{All: true, Force: force})
	if err != nil {
		if strings.Contains(err.Error(), "nothing to push") {
			res = &repo.PushResult{}
		} else {
			return err
		}
	}
	warn := ""
	if meta != nil {
		warn = placeOnDeployment(d, me+"/"+name, meta, folders)
	}
	if res.Objects == 0 {
		fmt.Printf("%s %s %s\n", green("✔"), name, dim("already up to date"+warn))
	} else {
		fmt.Printf("%s %s %s\n", green("✔"), name, dim(fmt.Sprintf("%d objects, %s%s", res.Objects, human(res.Bytes), warn)))
	}
	return nil
}

// placeOnDeployment makes the project's settings and folder there match the local ones. Problems are reported next to the
// project, not fatal: the history has already gone up.
func placeOnDeployment(d *Deploy, name string, m *repo.Meta, folders map[string]string) string {
	var notes []string
	enc := url.PathEscape(strings.Split(name, "/")[0]) + "/" + url.PathEscape(strings.Split(name, "/")[1])
	// settings (description, links, theme ...): the server ignores visibility, people and folder in this call
	if _, _, err := callDeploy(d.URL, d.Token, "PUT", "/api/r/"+enc+"/meta", m); err != nil {
		notes = append(notes, "settings not copied: "+err.Error())
	}
	if m.Folder != "" {
		if err := ensureRemoteFolders(d, m.Folder, folders); err != nil {
			notes = append(notes, "folder not created: "+err.Error())
		} else {
			_, cur, _ := callDeploy(d.URL, d.Token, "GET", "/api/node/"+enc, nil)
			here := ""
			if n, ok := cur["node"].(map[string]any); ok {
				here, _ = n["folder"].(string)
			}
			if !strings.EqualFold(here, m.Folder) {
				if _, _, err := callDeploy(d.URL, d.Token, "POST", "/api/node/"+enc+"/move", map[string]string{"to": m.Folder}); err != nil {
					notes = append(notes, "not moved into "+m.Folder+": "+err.Error())
				}
			}
		}
	}
	vis := m.Visibility
	if m.Folder != "" && (vis == "" || vis == "org" || vis == "inherit") {
		vis = "inherit"
	}
	if vis == "public" || vis == "private" || vis == "inherit" {
		if vis != "private" || m.Folder != "" {
			if _, _, err := callDeploy(d.URL, d.Token, "PUT", "/api/node/"+enc+"/visibility", map[string]string{"visibility": vis}); err != nil {
				notes = append(notes, "visibility left as is: "+err.Error())
			}
		}
	}
	if len(notes) == 0 {
		return ""
	}
	return " (" + strings.Join(notes, "; ") + ")"
}

// ensureRemoteFolders creates team, team/inner, ... on the deployment, copying each folder's visibility.
func ensureRemoteFolders(d *Deploy, path string, folders map[string]string) error {
	parent, cur := "", ""
	for _, part := range strings.Split(path, "/") {
		if cur == "" {
			cur = part
		} else {
			cur = cur + "/" + part
		}
		vis := folders[strings.ToLower(cur)]
		if vis == "" {
			vis = "private"
			if parent != "" {
				vis = "inherit"
			}
		}
		code, _, err := callDeploy(d.URL, d.Token, "POST", "/api/folders", map[string]string{"parent": parent, "name": part, "visibility": vis})
		if err != nil && code != 409 { // 409: it is already there
			return err
		}
		parent = cur
	}
	return nil
}

// inHTTPClone: you are inside a project that was cloned from a server, so a plain `pry push` means "this project".
func inHTTPClone() bool {
	r, err := needRepo()
	if err != nil {
		return false
	}
	defer r.Close()
	return strings.HasPrefix(r.Cfg.Remote, "http://") || strings.HasPrefix(r.Cfg.Remote, "https://")
}
