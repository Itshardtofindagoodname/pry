package main

import (
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"

	"pry/internal/repo"
)

func registerCollab() {
	reg(&command{"fork", nil, "Share", "fork [new-name]", "make your own copy of this project on the server", cmdFork})
	reg(&command{"pr", []string{"pull-request"}, "Share", "pr [list | new | show <n> | comment <n> | summary <n> | merge <n> | close <n> | reopen <n>]", "propose a lane for merging, review it, merge it", func(a []string) error { return cmdThreads(repo.KindPR, a) }})
	reg(&command{"issue", []string{"issues"}, "Share", "issue [list | new | show <n> | comment <n> | summary <n> | close <n> | reopen <n>]", "track a problem or an idea, with a summary on top", func(a []string) error { return cmdThreads(repo.KindIssue, a) }})
}

// serverAPI talks to the org server, or to the local server when it is running.
func serverAPI(method, path string, body any) (map[string]any, error) {
	if glob.Mode == "org" && glob.OrgURL != "" {
		return api(method, path, body)
	}
	if !serverUp() {
		return nil, errors.New("this needs the pry server: start it with `pry server`, or connect to your organization with `pry login <url>`")
	}
	return apiAt(fmt.Sprintf("http://127.0.0.1:%d", glob.Port), method, path, body)
}

// remoteName is the project's name on the server (it can differ from the folder name).
func remoteName(r *repo.Repo) string {
	spec := r.Cfg.Remote
	switch {
	case strings.HasPrefix(spec, "local:"):
		return strings.TrimPrefix(spec, "local:")
	case strings.Contains(spec, "/r/"):
		return spec[strings.LastIndex(spec, "/r/")+3:]
	}
	return r.Cfg.Name
}

func cmdFork(args []string) error {
	fs := newFS("fork")
	if err := fs.parse(args); err != nil {
		return err
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	body := map[string]string{}
	if len(fs.pos) > 0 {
		body["name"] = fs.pos[0]
	}
	out, err := serverAPI("POST", "/api/r/"+url.PathEscape(remoteName(r))+"/fork", body)
	if err != nil {
		return err
	}
	name := fmt.Sprint(out["name"])
	fmt.Printf("%s forked %s as %s\n", green("✔"), remoteName(r), bold(name))
	fmt.Printf("  get it on your machine:  %s\n", dim("pry clone "+remoteURLFor(name)))
	fmt.Printf("  see it in the browser:   %s\n", dim(projectURL(name)))
	return nil
}

func threadPath(r *repo.Repo, rest string) string {
	return "/api/r/" + url.PathEscape(remoteName(r)) + "/threads" + rest
}

func parseN(fs *fset, verb string) (int, error) {
	if len(fs.pos) < 2 {
		return 0, fmt.Errorf("which one? pry %s %s <number>", "pr|issue", verb)
	}
	n, err := strconv.Atoi(strings.TrimPrefix(fs.pos[1], "#"))
	if err != nil {
		return 0, fmt.Errorf("%q is not a number", fs.pos[1])
	}
	return n, nil
}

func cmdThreads(kind string, args []string) error {
	fs := newFS(kind)
	title := fs.String("t", "", "")
	body := fs.String("b", "", "")
	lane := fs.String("lane", "", "")
	into := fs.String("into", "", "")
	upstream := fs.Bool("upstream", false, "")
	how := fs.String("how", "join", "")
	msg := fs.String("m", "", "")
	all := fs.Bool("all", false, "")
	if err := fs.parse(args); err != nil {
		return err
	}
	verb := "list"
	if len(fs.pos) > 0 {
		verb = fs.pos[0]
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	one := map[string]string{repo.KindPR: "pull request", repo.KindIssue: "issue"}[kind]
	page := map[string]string{repo.KindPR: "pull", repo.KindIssue: "issue"}[kind]
	name := remoteName(r)

	switch verb {
	case "list", "ls":
		state := "open"
		if *all {
			state = "all"
		}
		out, err := serverAPI("GET", threadPath(r, "?kind="+kind+"&state="+state), nil)
		if err != nil {
			return err
		}
		items, _ := out["items"].([]any)
		if len(items) == 0 {
			fmt.Println(dim("  no " + one + "s"))
		}
		for _, x := range items {
			t := x.(map[string]any)
			line := fmt.Sprintf("  #%-4v %-7v %s", t["n"], t["state"], bold(fmt.Sprint(t["title"])))
			if kind == repo.KindPR {
				from := fmt.Sprint(t["headLane"])
				if hr, _ := t["headRepo"].(string); hr != "" {
					from = hr + ":" + from
				}
				line += dim(fmt.Sprintf("  %s → %v", from, t["baseLane"]))
			}
			if rv, _ := t["review"].(string); rv != "" {
				line += "  " + accent(rv)
			}
			fmt.Println(line)
		}
		return nil

	case "new", "open", "create":
		if strings.TrimSpace(*title) == "" {
			return fmt.Errorf("give it a title: pry %s new -t \"what changes\" [-b \"details\"]", kind)
		}
		target := name
		payload := map[string]any{"kind": kind, "title": *title, "body": *body}
		if kind == repo.KindPR {
			cur, _, _ := r.Head()
			l := *lane
			if l == "" {
				l = cur
			}
			if l == "" {
				return errors.New("no lane to propose: name one with --lane")
			}
			payload["headLane"], payload["baseLane"] = l, *into
			if *upstream {
				info, err := serverAPI("GET", "/api/r/"+url.PathEscape(name)+"/info", nil)
				if err != nil {
					return err
				}
				f, _ := info["fork"].(map[string]any)
				if f == nil {
					return errors.New("this project isn't a fork of something you can read")
				}
				target = fmt.Sprint(f["of"])
				payload["headRepo"] = name
			}
			if _, err := r.Resolve(l); err != nil {
				return err
			}
			fmt.Println(dim("  note: the server sees the lane as you last pushed it (`pry push` first if you have newer moments)"))
		}
		out, err := serverAPI("POST", "/api/r/"+url.PathEscape(target)+"/threads", payload)
		if err != nil {
			return err
		}
		fmt.Printf("%s opened %s #%v\n  %s\n", green("✔"), one, out["n"], dim(projectURL(target)+"/"+page+"?n="+fmt.Sprint(out["n"])))
		return nil
	}

	n, err := parseN(fs, verb)
	if err != nil {
		return err
	}
	p := threadPath(r, "/"+strconv.Itoa(n))
	switch verb {
	case "show":
		out, err := serverAPI("GET", p, nil)
		if err != nil {
			return err
		}
		t, _ := out["thread"].(map[string]any)
		fmt.Printf("%s #%v  %s  %s\n", accent("●"), t["n"], bold(fmt.Sprint(t["title"])), dim(fmt.Sprint(t["state"])))
		fmt.Printf("  %s\n", dim(fmt.Sprintf("by %v · %s", t["author"], ago(int64(t["created"].(float64))))))
		if s, _ := t["summary"].(string); s != "" {
			fmt.Printf("\n  %s %s\n", bold("Summary:"), s)
		}
		if b, _ := t["body"].(string); strings.TrimSpace(b) != "" {
			fmt.Printf("\n%s\n", indent(b))
		}
		if st, _ := out["status"].(map[string]any); st != nil {
			ahead, _ := st["ahead"].([]any)
			fmt.Printf("\n  %d moments ahead, %v behind %v\n", len(ahead), st["behind"], t["baseLane"])
			switch cs, _ := st["conflicts"].([]any); {
			case t["state"] != "open":
			case len(cs) > 0:
				fmt.Printf("  %s conflicts in: %s\n", yellow("!"), joinAny(cs))
			case st["mergeable"] == true:
				fmt.Printf("  %s ready to merge\n", green("✔"))
			}
		}
		if evs, _ := t["events"].([]any); len(evs) > 0 {
			fmt.Println()
			for _, e := range evs {
				ev := e.(map[string]any)
				switch ev["kind"] {
				case "comment", "review":
					fmt.Printf("  %s %s %s\n%s\n", bold(fmt.Sprint(ev["author"])), dim(fmt.Sprint(ev["kind"])+" "+fmt.Sprint(ev["verdict"])), dim(ago(int64(ev["time"].(float64)))), indent(fmt.Sprint(ev["body"])))
				default:
					fmt.Printf("  %s\n", dim(fmt.Sprintf("%v %v", ev["kind"], ev["body"])))
				}
			}
		}
		return nil
	case "comment":
		text := strings.TrimSpace(*body + *msg)
		if text == "" {
			return errors.New("what do you want to say? pry " + kind + " comment " + strconv.Itoa(n) + " -m \"text\"")
		}
		if _, err := serverAPI("POST", p+"/comment", map[string]string{"body": text}); err != nil {
			return err
		}
		fmt.Println(green("✔"), "comment added")
	case "summary":
		text := strings.TrimSpace(*body + *msg)
		if len(fs.pos) > 2 {
			text = strings.Join(fs.pos[2:], " ")
		}
		if _, err := serverAPI("PATCH", p, map[string]string{"summary": text}); err != nil {
			return err
		}
		fmt.Println(green("✔"), "summary saved")
	case "close", "reopen":
		st := map[string]string{"close": "closed", "reopen": "open"}[verb]
		if _, err := serverAPI("PATCH", p, map[string]string{"state": st}); err != nil {
			return err
		}
		fmt.Printf("%s #%d is now %s\n", green("✔"), n, st)
	case "merge":
		if kind != repo.KindPR {
			return errors.New("only pull requests are merged")
		}
		out, err := serverAPI("POST", p+"/merge", map[string]string{"how": *how, "message": *msg})
		if err != nil {
			return err
		}
		fmt.Printf("%s merged #%d into %v (%s)\n", green("✔"), n, out["baseLane"], *how)
		fmt.Println(dim("  `pry pull` to bring it into your copy"))
	default:
		return fmt.Errorf("unknown: pry %s %s (try list, new, show, comment, summary, merge, close, reopen)", kind, verb)
	}
	return nil
}

func indent(s string) string {
	lines := strings.Split(strings.TrimRight(s, "\n"), "\n")
	for i := range lines {
		lines[i] = "    " + lines[i]
	}
	return strings.Join(lines, "\n")
}

func joinAny(l []any) string {
	s := make([]string, len(l))
	for i, x := range l {
		s[i] = fmt.Sprint(x)
	}
	return strings.Join(s, ", ")
}
