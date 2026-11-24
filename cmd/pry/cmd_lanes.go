package main

import (
	"errors"
	"fmt"
	"strings"
)

func cmdLane(args []string) error {
	fs := newFS("lane")
	if err := fs.parse(args); err != nil {
		return err
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	sub := ""
	if len(fs.pos) > 0 {
		sub = fs.pos[0]
	}
	switch sub {
	case "", "list":
		cur, _, _ := r.Head()
		lanes := r.Lanes()
		if len(lanes) == 0 {
			fmt.Println(dim("no lanes yet - save your first moment and 'main' appears"))
			return nil
		}
		for _, n := range sortedKeys(lanes) {
			c, _ := r.GetCommit(lanes[n])
			mark, name := "  ", n
			if n == cur {
				mark, name = accent("▶ "), bold(accent(n))
			}
			info := ""
			if c != nil {
				info = dim(fmt.Sprintf("%s  %s · %s", lanes[n].Short(), firstLine(c.Msg), ago(c.Time)))
			}
			fmt.Printf("%s%-22s %s\n", mark, name, info)
		}
	case "new", "create":
		if len(fs.pos) < 2 {
			return errors.New("name the lane: pry lane new <name>")
		}
		if _, err := r.Hop(fs.pos[1], true, false); err != nil {
			return err
		}
		fmt.Printf("%s new lane %s - you're on it now\n", green("✔"), accent(fs.pos[1]))
	case "rm", "delete":
		if len(fs.pos) < 2 {
			return errors.New("which lane? pry lane rm <name>")
		}
		cur, _, _ := r.Head()
		if fs.pos[1] == cur {
			return errors.New("you're standing on that lane; hop somewhere else first")
		}
		if err := r.DeleteLane(fs.pos[1]); err != nil {
			return err
		}
		fmt.Printf("%s removed lane %s %s\n", green("✔"), fs.pos[1], dim("(its moments stay in history; `pry ops` can find them)"))
	case "mv", "rename":
		if len(fs.pos) < 3 {
			return errors.New("pry lane mv <old> <new>")
		}
		tip, ok := r.LaneTip(fs.pos[1])
		if !ok {
			return fmt.Errorf("no lane %q", fs.pos[1])
		}
		if _, exists := r.LaneTip(fs.pos[2]); exists {
			return fmt.Errorf("lane %q already exists", fs.pos[2])
		}
		if err := r.SetLane(fs.pos[2], tip); err != nil {
			return err
		}
		if cur, _, _ := r.Head(); cur == fs.pos[1] {
			r.SetHeadLane(fs.pos[2])
		}
		r.DeleteLane(fs.pos[1])
		fmt.Printf("%s %s -> %s\n", green("✔"), fs.pos[1], accent(fs.pos[2]))
	case "remote":
		b, err := remoteFor(r, false)
		if err != nil {
			return err
		}
		refs, err := b.Refs()
		if err != nil {
			return err
		}
		for _, n := range sortedKeys(refs.Lanes) {
			fmt.Printf("  %-22s %s\n", n, dim(refs.Lanes[n].Short()))
		}
	default:
		return fmt.Errorf("unknown lane action %q (new, rm, mv, remote)", sub)
	}
	return nil
}

func cmdHop(args []string) error {
	fs := newFS("hop")
	create := fs.Bool("c", false, "")
	force := fs.Bool("f", false, "")
	fs.BoolVar(force, "force", false, "")
	if err := fs.parse(args); err != nil {
		return err
	}
	if len(fs.pos) != 1 {
		return errors.New("where to? pry hop <lane|mark|moment>   (pry hop - goes back, -c creates a lane)")
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	res, err := r.Hop(fs.pos[0], *create, *force)
	if err != nil {
		return err
	}
	switch {
	case res.Created:
		fmt.Printf("%s new lane %s\n", green("✔"), accent(res.Lane))
	case res.Lane != "":
		fmt.Printf("%s hopped to lane %s %s\n", green("✔"), accent(res.Lane), dim(res.Target.Short()))
	default:
		fmt.Printf("%s now looking at moment %s\n", green("✔"), yellow(res.Target.Short()))
		fmt.Println(dim("  you're off any lane. To keep new work, `pry lane new <name>` first."))
	}
	if res.Carried > 0 {
		fmt.Printf("  %s\n", dim(plural(res.Carried, "unsaved edit", "unsaved edits")+" came along"))
	}
	return nil
}

func cmdJoin(args []string) error {
	fs := newFS("join")
	abort := fs.Bool("abort", false, "")
	if err := fs.parse(args); err != nil {
		return err
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	if *abort {
		if err := r.JoinAbort(); err != nil {
			return err
		}
		fmt.Println(green("✔") + " join cancelled; your tree is back to the last moment")
		return nil
	}
	if len(fs.pos) != 1 {
		return errors.New("join which lane? pry join <lane>")
	}
	res, err := r.Join(fs.pos[0])
	if err != nil {
		return err
	}
	switch {
	case res.UpToDate:
		fmt.Println(dim("already up to date - this lane already has everything from " + fs.pos[0]))
	case res.Fast:
		fmt.Printf("%s fast-forwarded to %s\n", green("✔"), yellow(res.ID.Short()))
		autoPush(r)
	case len(res.Conflicts) > 0:
		fmt.Printf("%s joined with %s - fix these, then `pry save`:\n", yellow("!"), plural(len(res.Conflicts), "conflict", "conflicts"))
		for _, c := range res.Conflicts {
			fmt.Println("   " + red(c))
		}
		fmt.Println(dim("  look for <<<<<<< ======= >>>>>>> markers; `pry join --abort` cancels"))
	default:
		fmt.Printf("%s joined %s into this lane as %s\n", green("✔"), accent(fs.pos[0]), yellow(res.ID.Short()))
		autoPush(r)
	}
	return nil
}

func cmdShelf(args []string) error {
	fs := newFS("shelf")
	msg := fs.String("m", "", "")
	if err := fs.parse(args); err != nil {
		return err
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	sub, id := "save", ""
	if len(fs.pos) > 0 {
		sub = fs.pos[0]
	}
	if len(fs.pos) > 1 {
		id = fs.pos[1]
	}
	switch sub {
	case "save", "push":
		m := *msg
		if m == "" && len(fs.pos) > 1 {
			m = strings.Join(fs.pos[1:], " ")
		}
		e, err := r.Shelve(m)
		if err != nil {
			return err
		}
		fmt.Printf("%s shelved %s %s\n", green("✔"), bold(e.Msg), dim("["+e.ID+"] - tree is clean again; `pry shelf pop` brings it back"))
	case "list", "ls":
		l := r.ShelfList()
		if len(l) == 0 {
			fmt.Println(dim("the shelf is empty"))
		}
		for _, e := range l {
			auto := ""
			if e.Auto {
				auto = dim(" (automatic safety copy)")
			}
			fmt.Printf("  %s  %s  %s%s\n", yellow(e.ID), e.Msg, dim("on "+laneName(e.Lane)+" · "+ago(e.Time/1e9)), auto)
		}
	case "pop", "apply":
		conflicts, err := r.ShelfPop(id, sub == "apply")
		if err != nil {
			return err
		}
		if len(conflicts) > 0 {
			fmt.Printf("%s brought it back, but %s - resolve the markers:\n", yellow("!"), plural(len(conflicts), "file clashes", "files clash"))
			for _, c := range conflicts {
				fmt.Println("   " + red(c))
			}
			fmt.Println(dim("  the shelf entry was kept; `pry shelf drop` when you're done"))
			return nil
		}
		fmt.Printf("%s shelf restored\n", green("✔"))
	case "drop":
		if err := r.ShelfDrop(id); err != nil {
			return err
		}
		fmt.Println(green("✔") + " dropped")
	default:
		return fmt.Errorf("unknown shelf action %q (save, list, pop, apply, drop)", sub)
	}
	return nil
}

func cmdMark(args []string) error {
	fs := newFS("mark")
	del := fs.Bool("d", false, "")
	if err := fs.parse(args); err != nil {
		return err
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	switch {
	case *del:
		if len(fs.pos) != 1 {
			return errors.New("pry mark -d <name>")
		}
		return r.DeleteMark(fs.pos[0])
	case len(fs.pos) == 0:
		marks := r.Marks()
		if len(marks) == 0 {
			fmt.Println(dim("no marks yet - `pry mark v1.0` names your current moment"))
		}
		for _, n := range sortedKeys(marks) {
			c, _ := r.GetCommit(marks[n])
			info := ""
			if c != nil {
				info = dim(marks[n].Short() + "  " + firstLine(c.Msg))
			}
			fmt.Printf("  %-18s %s\n", accent(n), info)
		}
		return nil
	}
	rev := "HEAD"
	if len(fs.pos) > 1 {
		rev = fs.pos[1]
	}
	h, err := r.Resolve(rev)
	if err != nil {
		return err
	}
	if _, exists := r.Marks()[fs.pos[0]]; exists {
		return fmt.Errorf("mark %q already exists (marks never move; delete it with -d first)", fs.pos[0])
	}
	if err := r.SetMark(fs.pos[0], h); err != nil {
		return err
	}
	fmt.Printf("%s marked %s as %s\n", green("✔"), yellow(h.Short()), accent(fs.pos[0]))
	return nil
}

func cmdUndo(args []string) error {
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	op, err := r.Undo()
	if err != nil {
		return err
	}
	_, h, _ := r.Head()
	fmt.Printf("%s undid %q - back at %s\n", green("↩"), op.Desc, yellow(h.Short()))
	fmt.Println(dim("  the undone moment is still stored; `pry ops` shows it"))
	return nil
}

func cmdOps(args []string) error {
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	ops := r.Ops()
	if len(ops) == 0 {
		fmt.Println(dim("nothing yet"))
	}
	from := max(0, len(ops)-30)
	for i := len(ops) - 1; i >= from; i-- {
		o := ops[i]
		fmt.Printf("  %s  %-6s %s  %s\n", yellow(o.ID), o.Kind, o.Desc, dim(ago(o.Time)))
	}
	return nil
}
