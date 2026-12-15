# Contributing to RTLStudio

Thank you for your interest in contributing to **RTLStudio**! Community contributions—bug reports, feature ideas, documentation improvements, and code—help make RTLStudio better for SystemVerilog, Verilog, and VHDL engineers everywhere.

> **Enjoying RTLStudio?** Please consider leaving a **Star** on the [RTLStudio GitHub repository](https://github.com/fpga2K/RTL-Studio) to help other hardware engineers discover the project and encourage ongoing development.

## Contact

Have a question, want to discuss an idea, or have a branch ready for review and merge? Reach out anytime at **[rtlstudio@2silicon.ai](mailto:rtlstudio@2silicon.ai)**.

---

## Contribution Workflow

### 1. Create an Issue First
Before starting work on a bug fix or new feature, please [open a GitHub Issue](https://github.com/fpga2K/RTL-Studio/issues) describing:
- The problem you're solving or the feature you'd like to add
- Reproduction steps (for bugs), including your OS, VS Code version, HDL language/standard, and OSS CAD Suite version if applicable
- Your proposed approach (optional, especially helpful for larger changes)

This keeps work visible, prevents duplicate effort, and gives you an issue number for your branch.

### 2. Create a Branch from `main`
Fork the repository (if you do not have direct push access), sync with the latest `main`, and create a feature branch named `feature/contrib_issue<issue-number>`—for example, for issue `#42`:

```bash
git checkout main
git pull origin main
git checkout -b feature/contrib_issue42
```

### 3. Develop & Test
Keep changes focused on the issue, follow the existing code style, and add or update tests in `test/` for any new behavior or bug fixes.

Run the automated test suite from the repository root:

```bash
node --test test/toolArgs.test.js test/projectSetup.test.js test/standardsAndToolchain.test.js
```

To run the full extension integration suite (including live `yosys`, `slang`, and `ghdl` checks), copy `test/rtl-studio.test.example.json` to a local config file pointing to your toolchain and sample HDL project, then run:

```bash
RTL_STUDIO_CONFIG=/path/to/your-test-config.json node --test test/extension.test.js
```

To package and test your changes directly inside VS Code:

```bash
python3 build_vsix.py
code --install-extension rtl-studio-*.vsix --force
```

Then reload VS Code (**Developer: Reload Window**) and verify your changes manually.

### 4. Submit for Review & Merge
Once all tests pass and your branch is ready:
1. Push your branch (`git push -u origin feature/contrib_issue42`).
2. Open a Pull Request targeting `main` and reference your issue in the description (e.g., `Closes #42`), along with a brief summary of what you changed and how you tested it.
3. Email **[rtlstudio@2silicon.ai](mailto:rtlstudio@2silicon.ai)** with a link to your PR/issue so it can be reviewed and merged promptly.

---

## Guidelines
- **Keep PRs focused:** One issue per branch/PR makes review faster and cleaner.
- **Leave versioning to the maintainer:** Do not bump the version in `package.json`, commit `.vsix` files, or edit `CHANGELOG.md`—versioning and release packaging are handled during merge.
- **No hardcoded local paths:** Keep all tool and project paths configurable via VS Code Global Settings (`rtlStudio.*`) or `.rtl-studio.json`.
- **Update documentation:** If your change adds or modifies user-facing settings, commands, or workflows, update `README.md` or `USER_GUIDE.md` accordingly.
- **License:** By contributing, you agree that your contributions will be licensed under the project's [MIT License](LICENSE).

Thanks again for helping build RTLStudio—and don't forget to **star the repo** if you find it useful!
