package main

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"pry/internal/repo"
)

func registerSeq() {
	reg(&command{"cherry", []string{"pick", "cherry-pick"}, "Time & lanes", "cherry <rev...> | cherry --continue | cherry --abort", "copy single moments onto this lane", func(a []string) error { return cmdSeq("cherry", a) }})
	reg(&command{"rebase", nil, "Time & lanes", "rebase <lane|rev> | rebase --continue | rebase --abort", "replay this lane's moments on top of another lane", func(a []string) error { return cmdSeq("rebase", a) }})
	reg(&command{"blame", []string{"who", "annotate"}, "Everyday", "blame <file> [rev]", "who last changed each line, and in which moment", cmdBlame})
}

func cmdSeq(name string, args []string) error {
	fs := newFS(name)
	cont := fs.Bool("continue", false, "")
	abort := fs.Bool("abort", false, "")
	force := fs.Bool("force", false, "")
	if err := fs.parse(args); err != nil {
		return err
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	var res *repo.SeqResult
	switch {
	case *abort:
		if err := r.SeqAbort(); err != nil {
			return err
		}
		fmt.Printf("%s %s cancelled; your lane and files are back as they were\n", green("✔"), name)
		return nil
	case *cont:
		res, err = r.SeqContinue(*force)
	case name == "cherry":
		res, err = r.Pick(fs.pos)
	default:
		if len(fs.pos) != 1 {
			return errors.New("rebase onto what? pry rebase <lane|rev>")
		}
		res, err = r.Rebase(fs.pos[0])
	}
	if err != nil {
		return err
	}
	switch {
	case res.UpToDate:
		fmt.Println(dim("already based on that - nothing to replay"))
	case len(res.Conflicts) > 0:
		cm, _ := r.GetCommit(res.Cur)
		msg := ""
		if cm != nil {
			msg = ` "` + firstLine(cm.Msg) + `"`
		}
		fmt.Printf("%s stopped at %s%s - %s:\n", yellow("!"), res.Cur.Short(), msg, plural(len(res.Conflicts), "conflict", "conflicts"))
		for _, c := range res.Conflicts {
			fmt.Println("   " + red(c))
		}
		fmt.Printf("  %s\n", dim(fmt.Sprintf("fix the <<<<<<< markers, then `pry %s --continue` (or `pry %s --abort`)", name, name)))
	default:
		what := "picked"
		if name == "rebase" {
			what = "replayed"
		}
		fmt.Printf("%s %s %s - lane is now at %s\n", green("✔"), what, plural(res.Picked, "moment", "moments"), yellow(res.ID.Short()))
		fmt.Println(dim("  `pry undo` takes it back"))
		if name == "rebase" {
			pushAfterRewrite(r)
		} else {
			autoPush(r)
		}
	}
	return nil
}

// A rebase rewrites history, so the copy on the remote has to be replaced, not extended.
func pushAfterRewrite(r *repo.Repo) {
	if r.Cfg.Remote == "" {
		return
	}
	if !strings.HasPrefix(r.Cfg.Remote, "local:") {
		fmt.Println(dim("  history changed: update the server with `pry push --force`"))
		return
	}
	if !r.Cfg.AutoPush {
		return
	}
	b, err := remoteFor(r, true)
	if err == nil {
		_, err = r.Push(b, repo.PushOpts{Force: true})
		closeBackend(b)
	}
	if err != nil {
		fmt.Println(yellow("  ! couldn't mirror to your hub: ") + err.Error())
	} else {
		fmt.Println(dim("  mirrored to your local hub"))
	}
}

func cmdBlame(args []string) error {
	fs := newFS("blame")
	if err := fs.parse(args); err != nil {
		return err
	}
	if len(fs.pos) < 1 || len(fs.pos) > 2 {
		return errors.New("pry blame <file> [rev]")
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	rel, err := relPaths(r, fs.pos[:1])
	if err != nil {
		return err
	}
	rev := "HEAD"
	if len(fs.pos) == 2 {
		rev = fs.pos[1]
	}
	tip, err := r.Resolve(rev)
	if err != nil {
		return err
	}
	lines, err := r.Blame(tip, rel[0])
	if err != nil {
		return err
	}
	type who struct{ author, when string }
	info := map[repo.Hash]who{}
	aw, nw := 0, len(fmt.Sprint(len(lines)))
	for _, l := range lines {
		if _, ok := info[l.Commit]; ok {
			continue
		}
		c, err := r.GetCommit(l.Commit)
		if err != nil {
			continue
		}
		info[l.Commit] = who{c.Author, time.Unix(c.Time, 0).Format("2006-01-02")}
		aw = max(aw, len(c.Author))
	}
	var prev repo.Hash
	for i, l := range lines {
		w := info[l.Commit]
		sha := yellow(l.Commit.Short())
		if l.Commit == prev {
			sha = dim("  ·     ")
		}
		prev = l.Commit
		fmt.Printf("%s %s %-*s %s %*d) %s\n", sha, dim(w.when), aw, w.author, dim("│"), nw, i+1, l.Text)
	}
	return nil
}
