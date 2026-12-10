<div align="center">

# 🪿 honk

**A goose in your menubar that honks when a pull request waits on you.**

![macOS](https://img.shields.io/badge/macOS-menubar-000?logo=apple&logoColor=white)
![Go](https://img.shields.io/badge/Go-1.26-00ADD8?logo=go&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-Claude_Code-D97757?logo=anthropic&logoColor=white)

https://github.com/user-attachments/assets/a00eff36-ebc2-4ee6-a85a-a2f29b8b9e29

</div>

## Why

Geese can honk, but they can also hiss.

- 🔔 **It honks when you block someone:** a review request, a re-review or an @mention.
- 🐣 **It peeps like a gosling when your own PR needs you:** a conflict, red CI, requested changes, or ready to merge.
- 🕸️ **It draws which PRs wait on which,** from `go.mod`, submodules, PR text and stacks.
- 🤖 **Claude Code can ask it** what waits on you.
- 🔒 **It talks only to GitHub,** with your `gh` login.

## Start

```bash
brew install go-task git-lfs && git lfs install
git clone https://github.com/joeriddles/honk && cd honk
task install && open ~/Applications/honk.app
```

The sounds are in Git LFS, so `go install` does not work.

Apple does not notarize the [release](https://github.com/joeriddles/honk/releases/latest) app, so clear its quarantine flag before you open it:

```bash
xattr -dr com.apple.quarantine /Applications/honk.app
```

## The graph

Click **Open Graph** in the menu.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/graph-dark.png">
  <img alt="The honk graph: PRs in repo boxes, with arrows from each dependency to the PR that waits on it" src="docs/graph-light.png">
</picture>

## Claude Code

Run `task mcp`, then ask Claude Code *"check on my open PRs"*.

---

<sub>The honk is a real Canada goose, from a public-domain US National Park Service [recording](https://commons.wikimedia.org/wiki/File:Branta_canadensis.ogg). The peep is a real gosling, from a CC0 Freesound [recording](https://freesound.org/people/ChunaawChika09/sounds/581153/) by ChunaawChika09.</sub>
