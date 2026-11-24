package main

import (
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"

	"pry/internal/repo"
)

// `pry folder ...` and `pry repo ...`: manage who can see what on a connected free deployment. A folder holds
// projects (and other folders); people added to a folder get access to everything inside it. A project can be
// made private inside a folder, and then only the people you pick (inside the folder or not) can see it.

func cmdFolder(args []string) error   { return nodeCmd("folder", args) }
func cmdRepoNode(args []string) error { return nodeCmd("repo", args) }

var trashID = regexp.MustCompile(`^[0-9a-f]{8,64}$`)

func nodeCmd(kind string, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("pry %s new|show|add|rm|visibility|move|delete ... (see `pry help %s`)", kind, kind)
	}
	d, err := folderTarget()
	if err != nil {
		return err
	}
	sub, rest := args[0], args[1:]
	call := func(method, path string, body any) (map[string]any, error) {
		code, out, err := callDeploy(d.URL, d.Token, method, path, body)
		if err != nil {
			if code == 404 {
				return nil, errors.New("not found (or you don't have access)")
			}
			return nil, errors.New(describeDeployErr(code, err))
		}
		return out, nil
	}
	me := ""
	if kind == "repo" && glob.Deploy != nil {
		me, err = deployUser(d) // on a deployment a project's address is <you>/<name>
		if err != nil {
			return err
		}
	}
	pathArg := func(i int) (string, error) {
		if len(rest) <= i {
			return "", fmt.Errorf("which %s? pry %s %s <path>", kind, kind, sub)
		}
		p := strings.Trim(rest[i], "/")
		if me != "" && !strings.Contains(p, "/") {
			p = me + "/" + p
		}
		if err := repo.ValidName(p); err != nil {
			return "", err
		}
		return p, nil
	}
	switch sub {
	case "new":
		fs := newFS("new")
		public := fs.Bool("public", false, "")
		if err := fs.parse(rest); err != nil {
			return err
		}
		if len(fs.pos) != 1 {
			return fmt.Errorf("pry %s new <path> [--public]", kind)
		}
		p := strings.Trim(fs.pos[0], "/")
		if err := repo.ValidName(p); err != nil {
			return err
		}
		parent, name := "", p
		if i := strings.LastIndex(p, "/"); i >= 0 {
			parent, name = p[:i], p[i+1:]
		}
		vis := "private"
		if parent != "" {
			vis = "inherit" // inside a folder: same visibility and people as the folder, until you say otherwise
		}
		if *public {
			vis = "public"
		}
		route := "/api/folders"
		if kind == "repo" {
			route = "/api/repos"
		}
		if _, err := call("POST", route, map[string]string{"parent": parent, "name": name, "visibility": vis}); err != nil {
			return err
		}
		fmt.Printf("%s created %s %s %s\n", green("✔"), kind, bold(p), dim("("+vis+")"))
	case "list":
		out, err := call("GET", "/api/roots", nil)
		if err != nil {
			return err
		}
		printItems(out["items"])
	case "show":
		p, err := pathArg(0)
		if err != nil {
			return err
		}
		out, err := call("GET", "/api/node/"+p, nil)
		if err != nil {
			return err
		}
		n, _ := out["node"].(map[string]any)
		fmt.Printf("%s %s  %s\n", accent("◆"), bold(p), dim(fmt.Sprint(n["kind"])+", "+fmt.Sprint(n["visibility"])+", your access: "+fmt.Sprint(out["level"])))
		if people, ok := n["people"].(map[string]any); ok && len(people) > 0 {
			names := make([]string, 0, len(people))
			for u := range people {
				names = append(names, u)
			}
			sort.Strings(names)
			for _, u := range names {
				fmt.Printf("  %-20s %v\n", u, people[u])
			}
		}
		printItems(out["children"])
	case "add", "rm":
		p, err := pathArg(0)
		if err != nil {
			return err
		}
		if len(rest) < 2 {
			return fmt.Errorf("pry %s %s <path> <user>%s", kind, sub, map[bool]string{true: " [read|write|admin]", false: ""}[sub == "add"])
		}
		role := any(nil)
		if sub == "add" {
			r := "read"
			if len(rest) > 2 {
				r = rest[2]
			}
			if r != "read" && r != "write" && r != "admin" {
				return errors.New("role must be read, write or admin")
			}
			role = r
		}
		if _, err := call("PUT", "/api/node/"+p+"/people", map[string]any{"user": rest[1], "role": role}); err != nil {
			return err
		}
		if sub == "add" {
			fmt.Printf("%s %s can now %s %s\n", green("✔"), rest[1], role, p)
		} else {
			fmt.Printf("%s %s removed from %s\n", green("✔"), rest[1], p)
		}
	case "visibility", "vis":
		p, err := pathArg(0)
		if err != nil {
			return err
		}
		if len(rest) < 2 || (rest[1] != "public" && rest[1] != "private" && !(kind == "repo" && rest[1] == "inherit")) {
			return fmt.Errorf("pry %s visibility <path> %s", kind, map[bool]string{true: "public|private|inherit", false: "public|private"}[kind == "repo"])
		}
		if _, err := call("PUT", "/api/node/"+p+"/visibility", map[string]string{"visibility": rest[1]}); err != nil {
			return err
		}
		fmt.Printf("%s %s is now %s\n", green("✔"), p, rest[1])
	case "move":
		p, err := pathArg(0)
		if err != nil {
			return err
		}
		if len(rest) < 2 {
			return fmt.Errorf("pry %s move <path> <new-parent-folder>", kind)
		}
		if err := repo.ValidName(strings.Trim(rest[1], "/")); err != nil {
			return err
		}
		if _, err := call("POST", "/api/node/"+p+"/move", map[string]string{"to": strings.Trim(rest[1], "/")}); err != nil {
			return err
		}
		fmt.Printf("%s moved %s into %s\n", green("✔"), p, rest[1])
	case "delete":
		p, err := pathArg(0)
		if err != nil {
			return err
		}
		if _, err := call("DELETE", "/api/node/"+p, nil); err != nil {
			return err
		}
		if glob.Deploy != nil {
			fmt.Printf("%s %s moved to the trash %s\n", green("✔"), p, dim("(`pry folder trash` lists it; `pry folder restore <id>` brings it back)"))
		} else {
			fmt.Printf("%s %s deleted\n", green("✔"), p)
		}
	case "trash":
		out, err := call("GET", "/api/trash", nil)
		if err != nil {
			return err
		}
		printItems(out["items"])
	case "restore":
		if len(rest) != 1 || !trashID.MatchString(rest[0]) {
			return errors.New("pry folder restore <id>  (ids come from `pry folder trash`)")
		}
		if _, err := call("POST", "/api/trash/"+rest[0]+"/restore", nil); err != nil {
			return err
		}
		fmt.Printf("%s restored\n", green("✔"))
	default:
		return fmt.Errorf("unknown: pry %s %s", kind, sub)
	}
	return nil
}

func printItems(v any) {
	items, _ := v.([]any)
	if len(items) == 0 {
		fmt.Println(dim("  (nothing)"))
		return
	}
	for _, it := range items {
		m, _ := it.(map[string]any)
		name := m["path"]
		if name == nil {
			name = m["name"]
		}
		extra := []string{}
		for _, k := range []string{"kind", "visibility", "level", "id"} {
			if m[k] != nil {
				extra = append(extra, fmt.Sprint(m[k]))
			}
		}
		fmt.Printf("  %-32v %s\n", name, dim(strings.Join(extra, ", ")))
	}
}

// folderTarget says which server the folder commands talk to: a connected free deployment, else your organization
// server, else the local server on this computer (start it with `pry server`).
func folderTarget() (*Deploy, error) {
	if glob.Deploy != nil {
		return glob.Deploy, nil
	}
	if glob.Mode == "org" && glob.OrgURL != "" {
		return &Deploy{URL: strings.TrimRight(glob.OrgURL, "/"), Token: glob.Token}, nil
	}
	base := fmt.Sprintf("http://127.0.0.1:%d", glob.Port)
	if info, err := repo.Probe(base); err != nil || info.Mode != "local" {
		return nil, errors.New("the local server isn't running: start it with `pry server`, or connect to a deployment with `pry connect <url>`")
	}
	return &Deploy{URL: base}, nil
}
