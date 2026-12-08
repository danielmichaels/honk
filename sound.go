package main

import (
	_ "embed"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
)

// honkWAV is a real Canada goose: two honks cut from a public-domain recording
// of the US National Park Service. The README says where it comes from.
//
//go:embed sounds/honk.wav
var honkWAV []byte

// goslingWAV is two peeps of a real gosling, cut from a CC0 recording on
// Freesound. It plays for changes on your own PRs. The README says where it
// comes from.
//
//go:embed sounds/gosling.wav
var goslingWAV []byte

// Sounds holds the paths of the WAV files that the player reads.
type Sounds struct{ honk, chirp string }

func WriteSounds() (*Sounds, error) {
	dir := filepath.Join(stateDir(), "sounds")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	s := &Sounds{honk: filepath.Join(dir, "honk.wav"), chirp: filepath.Join(dir, "chirp.wav")}
	if err := os.WriteFile(s.honk, honkWAV, 0o600); err != nil {
		return nil, err
	}
	if err := os.WriteFile(s.chirp, goslingWAV, 0o600); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Sounds) Honk()  { play(s.honk) }
func (s *Sounds) Chirp() { play(s.chirp) }

// play starts the system player and does not wait for it.
func play(path string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("afplay", path)
	case "linux", "freebsd", "openbsd":
		player := "paplay"
		if _, err := exec.LookPath(player); err != nil {
			player = "aplay"
		}
		cmd = exec.Command(player, path)
	default:
		return
	}
	if err := cmd.Start(); err != nil {
		slog.Warn("play sound", "err", err)
		return
	}
	go func() { _ = cmd.Wait() }()
}
