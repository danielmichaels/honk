package main

import (
	"bytes"
	"testing"
)

// After a clone without Git LFS, each file in sounds/ is a small text pointer,
// and the build embeds the pointer. This test catches that.
func TestSoundsAreWAV(t *testing.T) {
	for name, b := range map[string][]byte{"honk.wav": honkWAV, "gosling.wav": goslingWAV} {
		if !bytes.HasPrefix(b, []byte("RIFF")) || !bytes.Equal(b[8:12], []byte("WAVE")) {
			t.Errorf("sounds/%s is not a WAV file (%d bytes); run `git lfs pull`", name, len(b))
		}
	}
}
