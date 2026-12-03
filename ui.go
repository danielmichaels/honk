package main

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"mime"
	"net"
	"net/http"
)

// The React app in web/ builds into web/dist. `task build` runs that first.
//
//go:embed all:web/dist
var webDist embed.FS

// prSource gives the PR list. With refresh, it polls GitHub now.
type prSource func(ctx context.Context, includeIdle, refresh bool) (PRList, error)

// uiAddr is HONK on a phone keypad. A fixed port keeps the page's address, and
// so its origin and browser storage, the same across restarts.
const uiAddr = "127.0.0.1:4665"

// startUI serves the web UI on 127.0.0.1 in the background and returns its URL.
// The page talks only to this server, never to GitHub. When another program
// holds uiAddr, honk takes any free port.
func startUI(src prSource, graph graphSource, edits *edgeStore) (string, error) {
	ln, err := net.Listen("tcp", uiAddr)
	if err != nil {
		slog.Warn("ui port in use, taking a free port", "addr", uiAddr, "err", err)
		ln, err = net.Listen("tcp", "127.0.0.1:0")
	}
	if err != nil {
		return "", err
	}
	go func() {
		if err := http.Serve(ln, uiHandler(ln.Addr().String(), src, graph, edits)); err != nil {
			slog.Warn("serve ui", "err", err)
		}
	}()
	return uiURL(ln), nil
}

func uiURL(ln net.Listener) string {
	return fmt.Sprintf("http://%s/", ln.Addr())
}

const maxEditBody = 16 << 10

func uiHandler(host string, src prSource, graph graphSource, edits *edgeStore) http.Handler {
	dist, _ := fs.Sub(webDist, "web/dist")
	mux := http.NewServeMux()
	mux.Handle("GET /", http.FileServerFS(dist))
	// The file server has no fallback, so the graph page needs its own route.
	graphPage := func(w http.ResponseWriter, r *http.Request) {
		http.ServeFileFS(w, r, dist, "graph.html")
	}
	mux.HandleFunc("GET /graph", graphPage)
	mux.HandleFunc("GET /graph/{$}", graphPage)
	mux.HandleFunc("GET /api/prs", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		out, err := src(r.Context(), q.Get("idle") == "1", q.Get("refresh") == "1")
		if err != nil {
			slog.Warn("list prs", "err", err)
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(out)
	})
	mux.HandleFunc("GET /api/graph", func(w http.ResponseWriter, r *http.Request) {
		in := graph()
		if in.Snap == nil {
			// The page waits while the error is empty, and shows it when not.
			msg := ""
			if in.Err != nil {
				msg = in.Err.Error()
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			json.NewEncoder(w).Encode(map[string]string{"error": msg})
			return
		}
		g := buildGraph(in)
		var err error
		if g.Edits, err = edits.Load(); err != nil {
			slog.Warn("load edges", "err", err)
		}
		writeJSON(w, g)
	})
	mux.HandleFunc("POST /api/graph/edits", func(w http.ResponseWriter, r *http.Request) {
		if msg := crossSite(r, host); msg != "" {
			http.Error(w, msg, http.StatusForbidden)
			return
		}
		if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
			http.Error(w, "the body must be application/json", http.StatusUnsupportedMediaType)
			return
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxEditBody))
		dec.DisallowUnknownFields()
		var e GraphEdit
		err := dec.Decode(&e)
		if err == nil {
			if err = dec.Decode(&struct{}{}); err == io.EOF {
				err = nil
			} else if err == nil {
				err = errors.New("more than one value")
			}
		}
		if err != nil {
			var big *http.MaxBytesError
			if errors.As(err, &big) {
				http.Error(w, "the edit is too big", http.StatusRequestEntityTooLarge)
				return
			}
			http.Error(w, "bad edit", http.StatusBadRequest)
			return
		}
		if err := e.check(); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		out, err := edits.Apply(e)
		if err != nil {
			slog.Warn("save edges", "err", err)
			http.Error(w, "cannot save the edit", http.StatusInternalServerError)
			return
		}
		writeJSON(w, out)
	})
	// Refuse other hosts, so a web page cannot read your PRs by DNS rebinding.
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != host {
			http.Error(w, "bad host", http.StatusForbidden)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

// crossSite gives why honk refuses a write from r, or "" when it does not.
// The Host check stops DNS rebinding, but a page on another site can still
// post to honk's address. Its browser sends that site's Origin.
func crossSite(r *http.Request, host string) string {
	o := r.Header.Get("Origin")
	if o == "" {
		return "no Origin"
	}
	if o != "http://"+host {
		return "bad Origin"
	}
	return ""
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}
