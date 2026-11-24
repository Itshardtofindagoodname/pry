package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

type pagePair struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

type page struct {
	Display  string     `json:"display"`
	Bio      string     `json:"bio"`
	Location string     `json:"location"`
	Website  string     `json:"website"`
	Stack    []string   `json:"stack"`
	Setup    []pagePair `json:"setup"`
	Aliases  []string   `json:"aliases"`
}

// syncProfile makes your page on the deployment match your local one. Your activity graph there counts moments by the
// name you save under here, which is usually not your account name there, so that name becomes an alias of your account.
// What you wrote about yourself locally is copied only while your page there is still empty; it never overwrites.
func syncProfile(d *Deploy, me string) error {
	var local page
	if b, err := os.ReadFile(filepath.Join(glob.Hub, "server.json")); err == nil {
		var cfg struct {
			Profiles map[string]page `json:"profiles"`
		}
		if json.Unmarshal(b, &cfg) == nil {
			local = cfg.Profiles[glob.Name]
		}
	}
	code, out, err := callDeploy(d.URL, d.Token, "GET", "/api/users/"+url.PathEscape(me), nil)
	if err != nil {
		return errors.New(describeDeployErr(code, err))
	}
	raw, _ := json.Marshal(out["profile"])
	var remote page
	json.Unmarshal(raw, &remote)
	before, _ := json.Marshal(remote)
	if remote.Display == "" && remote.Bio == "" && remote.Location == "" && remote.Website == "" && len(remote.Stack) == 0 && len(remote.Setup) == 0 {
		remote.Display, remote.Bio, remote.Location, remote.Website, remote.Stack, remote.Setup = local.Display, local.Bio, local.Location, local.Website, local.Stack, local.Setup
	}
	have := map[string]bool{strings.ToLower(me): true}
	for _, a := range remote.Aliases {
		have[strings.ToLower(a)] = true
	}
	for _, a := range append([]string{glob.Name}, local.Aliases...) { // names only: an email address would be shown to other people
		if a = strings.TrimSpace(a); a != "" && !strings.Contains(a, "@") && !have[strings.ToLower(a)] && len(remote.Aliases) < 10 {
			have[strings.ToLower(a)] = true
			remote.Aliases = append(remote.Aliases, a)
		}
	}
	if remote.Stack == nil {
		remote.Stack = []string{}
	}
	if remote.Setup == nil {
		remote.Setup = []pagePair{}
	}
	if remote.Aliases == nil {
		remote.Aliases = []string{}
	}
	after, _ := json.Marshal(remote)
	if string(before) == string(after) {
		return nil
	}
	if code, _, err := callDeploy(d.URL, d.Token, "PUT", "/api/users/"+url.PathEscape(me)+"/profile", remote); err != nil {
		return errors.New(describeDeployErr(code, err))
	}
	fmt.Printf("%s your page there now counts the moments you save as %s\n", green("✔"), bold(glob.Name))
	return nil
}
