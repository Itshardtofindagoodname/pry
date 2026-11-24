package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"pry/internal/hub"
	"pry/internal/repo"
)

func registerTools() {
	reg(&command{"server", []string{"home"}, "Share", "server [--port 7777] [--no-open] [--status] [--stop]", "open your projects homepage (localhost) or your org site; --status / --stop check or close it", cmdServer})
	reg(&command{"serve", nil, "Share", "serve [--addr :8080] [--data dir] [--mode org|local]", "run a pry server for deployment (Docker, Fly, Render, a VPS...)", cmdServe})
	reg(&command{"squeeze", []string{"gc"}, "Care & feeding", "squeeze [--remote]", "recompress history to the smallest size, losslessly", cmdSqueeze})
	reg(&command{"verify", []string{"fsck"}, "Care & feeding", "verify", "re-hash every stored byte to prove nothing is damaged", cmdVerify})
	reg(&command{"stats", []string{"weigh"}, "Care & feeding", "stats", "how big is the project, and how small did pry make it", cmdStats})
	reg(&command{"backup", nil, "Care & feeding", "backup [file.pryball]", "put the whole project history in one file you can keep anywhere", cmdBackup})
	reg(&command{"recover", nil, "Care & feeding", "recover <file.pryball> [folder]", "rebuild a project from a backup file", cmdRecover})
	reg(&command{"config", nil, "Care & feeding", "config [key value]", "name, email, mode, org-url, port, hub, update-source, autopush", cmdConfig})
}

func serverUp() bool {
	c := &http.Client{Timeout: 400 * time.Millisecond}
	resp, err := c.Get(fmt.Sprintf("http://127.0.0.1:%d/api/ping", glob.Port))
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == 200
}

// serverStatusStop implements `pry server --status` and `--stop`.
func serverStatusStop(home string, stop bool) error {
	if !serverUp() {
		fmt.Printf("%s the local server is not running %s\n", dim("○"), dim("(port "+strconv.Itoa(glob.Port)+")"))
		return nil
	}
	if !stop {
		fmt.Printf("%s running at %s\n", green("✔"), bold(home))
		return nil
	}
	req, _ := http.NewRequest("POST", strings.TrimSuffix(home, "/")+"/api/quit", nil)
	req.Header.Set("X-Pry", "1")
	resp, err := (&http.Client{Timeout: 3 * time.Second}).Do(req)
	if err != nil {
		return err
	}
	resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("the server on port %d refused to stop (HTTP %d); is it `pry server`? `pry serve` can only be stopped with Ctrl+C", glob.Port, resp.StatusCode)
	}
	for range 30 {
		if !serverUp() {
			fmt.Printf("%s stopped the local server\n", green("✔"))
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return errors.New("asked the server to stop but it is still answering")
}

func openBrowser(url string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	case "darwin":
		cmd = exec.Command("open", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	return cmd.Start()
}

func cmdServer(args []string) error {
	fs := newFS("server")
	port := fs.Int("port", 0, "")
	noOpen := fs.Bool("no-open", false, "")
	status := fs.Bool("status", false, "")
	stop := fs.Bool("stop", false, "")
	if err := fs.parse(args); err != nil {
		return err
	}
	if glob.Mode == "org" && (*status || *stop) {
		return errors.New("--status and --stop are for the local server; yours is an org server at " + glob.OrgURL)
	}
	if glob.Mode == "org" {
		fmt.Printf("%s your organization lives at %s\n", accent("◆"), bold(glob.OrgURL))
		if !*noOpen {
			return openBrowser(glob.OrgURL)
		}
		return nil
	}
	if *port != 0 {
		glob.Port = *port
	}
	home := fmt.Sprintf("http://localhost:%d/", glob.Port)
	if *status || *stop {
		return serverStatusStop(home, *stop)
	}
	if serverUp() {
		fmt.Printf("%s already running at %s\n", green("✔"), bold(home))
		if !*noOpen {
			openBrowser(home)
		}
		return nil
	}
	var ln net.Listener
	var err error
	for p := glob.Port; p < glob.Port+20; p++ {
		if ln, err = net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", p)); err == nil {
			glob.Port = p
			break
		}
	}
	if ln == nil {
		return fmt.Errorf("couldn't find a free port near %d: %v", glob.Port, err)
	}
	home = fmt.Sprintf("http://localhost:%d/", glob.Port)
	s, err := hub.New(hub.ModeLocal, glob.Hub)
	if err != nil {
		return err
	}
	s.Author = glob.Name
	quit := make(chan struct{}, 1)
	s.Quit = func() {
		select {
		case quit <- struct{}{}:
		default:
		}
	}
	srv := &http.Server{Handler: s.Handler(), ReadHeaderTimeout: 15 * time.Second}
	fmt.Printf("\n  %s  %s\n\n  %s  %s\n  %s  %s\n\n  %s\n\n", bold(accent("◆ pry")), dim("local home"), dim("projects"), bold(home), dim("data    "), glob.Hub, dim("press Ctrl+C to stop"))
	if !*noOpen {
		openBrowser(home)
	}
	done := make(chan struct{})
	go func() {
		c := make(chan os.Signal, 1)
		signal.Notify(c, os.Interrupt)
		select {
		case <-c:
		case <-quit:
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		srv.Shutdown(ctx)
		close(done)
	}()
	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	<-done
	fmt.Println(dim("stopped"))
	return nil
}

func cmdServe(args []string) error {
	fs := newFS("serve")
	addr := fs.String("addr", "", "")
	data := fs.String("data", "", "")
	mode := fs.String("mode", "", "")
	if err := fs.parse(args); err != nil {
		return err
	}
	pick := func(flagV, env, def string) string {
		if flagV != "" {
			return flagV
		}
		if v := os.Getenv(env); v != "" {
			return v
		}
		return def
	}
	m := pick(*mode, "PRY_MODE", hub.ModeOrg)
	d := pick(*data, "PRY_DATA", filepath.Join(pryHome(), "server"))
	a := pick(*addr, "PRY_ADDR", "")
	if a == "" {
		p := os.Getenv("PORT") // Render, Fly, Railway, Cloud Run...
		if p == "" {
			p = "8080"
		}
		a = ":" + p
	}
	s, err := hub.New(m, d)
	if err != nil {
		return err
	}
	fmt.Printf("pry %s server (%s mode) on %s, data in %s\n", version, m, a, d)
	return s.ListenAndServe(a)
}

func progressLine(label string) func(done, total int) {
	return func(done, total int) {
		if useColor && total > 0 {
			fmt.Printf("\r  %s %d%%  ", label, done*100/total)
		}
	}
}

func cmdSqueeze(args []string) error {
	fs := newFS("squeeze")
	remote := fs.Bool("remote", false, "")
	if err := fs.parse(args); err != nil {
		return err
	}
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	t0 := time.Now()
	res, err := r.Squeeze(progressLine("squeezing"))
	if err != nil {
		return err
	}
	fmt.Printf("\r%s squeezed %s → %s %s\n", green("✔"), human(res.Before), bold(human(res.After)), dim(fmt.Sprintf("(%.1fs, lossless - run `pry verify` to prove it)", time.Since(t0).Seconds())))
	if *remote {
		switch {
		case strings.HasPrefix(r.Cfg.Remote, "local:"):
			b, err := remoteFor(r, false)
			if err != nil {
				return err
			}
			defer closeBackend(b)
			if hr, ok := b.(*repo.Repo); ok {
				rr, err := hr.Squeeze(nil)
				if err != nil {
					return err
				}
				fmt.Printf("%s hub copy %s → %s\n", green("✔"), human(rr.Before), bold(human(rr.After)))
			}
		case glob.OrgURL != "":
			if _, err := api("POST", "/api/r/"+r.Cfg.Name+"/squeeze", map[string]string{}); err != nil {
				return err
			}
			fmt.Println(green("✔") + " server copy squeezed")
		}
	}
	return nil
}

func cmdVerify(args []string) error {
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	res, err := r.Verify(progressLine("checking"))
	if err != nil {
		return err
	}
	if len(res.Bad) > 0 {
		fmt.Printf("\r%s %d of %d objects are damaged:\n", red("✖"), len(res.Bad), res.Objects)
		for _, b := range res.Bad {
			fmt.Println("   " + b)
		}
		return errors.New("verification failed - restore from a backup or `pry pull` a healthy copy")
	}
	fmt.Printf("\r%s all %d stored objects match their fingerprints - nothing is damaged\n", green("✔"), res.Objects)
	return nil
}

func cmdStats(args []string) error {
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	st, err := r.RepoStats()
	if err != nil {
		return err
	}
	fmt.Printf("%s %s\n", accent("◆"), bold(r.Cfg.Name))
	fmt.Printf("  %-26s %s in %s\n", dim("newest moment"), bold(human(st.Logical)), plural(st.Files, "file", "files"))
	fmt.Printf("  %-26s %s  %s\n", dim("whole history on disk"), bold(human(st.Store.Stored)), dim(fmt.Sprintf("(%s of unique content)", human(st.Store.Raw))))
	if st.Store.Stored > 0 && st.Store.Raw > 0 {
		fmt.Printf("  %-26s %s\n", dim("compression"), green(fmt.Sprintf("%.1f× smaller", float64(st.Store.Raw)/float64(st.Store.Stored))))
	}
	fmt.Printf("  %-26s %d moments · %d lanes · %d marks · %d objects\n", dim("history"), st.Moments, st.Lanes, st.Marks, st.Store.Objects)
	return nil
}

func cmdBackup(args []string) error {
	r, err := needRepo()
	if err != nil {
		return err
	}
	defer r.Close()
	out := fmt.Sprintf("%s-%s.pryball", r.Cfg.Name, time.Now().Format("2006-01-02"))
	if len(args) > 0 {
		out = args[0]
	}
	f, err := os.Create(out)
	if err != nil {
		return err
	}
	if err := r.Backup(f); err != nil {
		f.Close()
		os.Remove(out)
		return err
	}
	f.Close()
	st, _ := os.Stat(out)
	fmt.Printf("%s %s %s\n", green("✔"), bold(out), dim("("+human(st.Size())+" - the entire history, all lanes, shelf and settings)"))
	return nil
}

func cmdRecover(args []string) error {
	if len(args) == 0 {
		return errors.New("pry recover <file.pryball> [folder]")
	}
	dir := strings.TrimSuffix(filepath.Base(args[0]), ".pryball")
	if len(args) > 1 {
		dir = args[1]
	}
	f, err := os.Open(args[0])
	if err != nil {
		return err
	}
	defer f.Close()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if err := repo.RestoreBackup(f, dir); err != nil {
		return err
	}
	r, err := repo.Find(dir)
	if err != nil {
		return err
	}
	defer r.Close()
	if err := r.Checkout(); err != nil {
		return err
	}
	fmt.Printf("%s project rebuilt in %s\n", green("✔"), dir)
	return nil
}

func cmdConfig(args []string) error {
	if len(args) == 0 {
		fmt.Printf("  name      %s\n  email     %s\n  mode      %s\n  org-url   %s\n  port      %d\n  hub       %s\n  update-source  %s\n", glob.Name, glob.Email, glob.Mode, glob.OrgURL, glob.Port, glob.Hub, updateSource())
		if glob.Token != "" {
			fmt.Printf("  token     %s\n", dim("(saved)"))
		}
		fmt.Printf("\n  %s\n", dim("pry config <key> <value>   -   autopush on|off applies to the current project"))
		return nil
	}
	if len(args) < 2 {
		return errors.New("pry config <key> <value>")
	}
	v := strings.Join(args[1:], " ")
	switch args[0] {
	case "name":
		glob.Name = v
	case "email":
		glob.Email = v
	case "mode":
		if v != "local" && v != "org" {
			return errors.New("mode is local or org")
		}
		glob.Mode = v
	case "org-url":
		glob.OrgURL = strings.TrimRight(v, "/")
	case "port":
		p, err := strconv.Atoi(v)
		if err != nil || p < 1 || p > 65535 {
			return errors.New("port must be 1-65535")
		}
		glob.Port = p
	case "hub":
		glob.Hub = v
	case "update-source":
		glob.UpdateSource = strings.TrimRight(v, "/")
	case "autopush":
		r, err := needRepo()
		if err != nil {
			return err
		}
		defer r.Close()
		r.Cfg.AutoPush = v == "on" || v == "true" || v == "yes"
		fmt.Printf("%s autopush %v\n", green("✔"), r.Cfg.AutoPush)
		return r.SaveConfig()
	default:
		return fmt.Errorf("unknown setting %q", args[0])
	}
	if err := glob.save(); err != nil {
		return err
	}
	fmt.Printf("%s saved\n", green("✔"))
	return nil
}
