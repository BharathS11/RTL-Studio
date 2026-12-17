#!/usr/bin/env python3
"""Package RTL Studio into a Marketplace-ready .vsix archive."""

import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PKG = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))

NAME = PKG["name"]
VSIX_BASE = "rtl-studio"
PUBLISHER = PKG["publisher"]
VERSION = PKG["version"]
DISPLAY_NAME = PKG["displayName"]
DESCRIPTION = PKG["description"]
OUT_VSIX = ROOT / f"{VSIX_BASE}-{VERSION}.vsix"

MIME_BY_EXT = {
    "json": "application/json",
    "js": "application/javascript",
    "css": "text/css",
    "md": "text/markdown",
    "png": "image/png",
    "svg": "image/svg+xml",
    "txt": "text/plain",
    "sh": "text/plain",
    "ps1": "text/plain",
    "vsixmanifest": "text/xml",
}

VSIX_MANIFEST = f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="{NAME}" Version="{VERSION}" Publisher="{PUBLISHER}" />
    <DisplayName>{DISPLAY_NAME}</DisplayName>
    <Description xml:space="preserve">{DESCRIPTION}</Description>
    <Tags>systemverilog,verilog,vhdl,pipelinec,pypeline,dslx,xls,hdl,rtl,fpga,asic,schematic,yosys,slang,ghdl</Tags>
    <Categories>Programming Languages,Visualization,Linters,Formatters</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{PKG['engines']['vscode']}" />
      <Property Id="Microsoft.VisualStudio.Services.Branding.Color" Value="#0f1c31" />
      <Property Id="Microsoft.VisualStudio.Services.Branding.Theme" Value="dark" />
    </Properties>
    <Icon>extension/media/icon.png</Icon>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/media/icon.png" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/CHANGELOG.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true" />
  </Assets>
</PackageManifest>
"""

INCLUDE_FILES = [
    ("package.json", "extension/package.json"),
    ("README.md", "extension/README.md"),
    ("USER_GUIDE.md", "extension/USER_GUIDE.md"),
    ("CHANGELOG.md", "extension/CHANGELOG.md"),
    ("LICENSE", "extension/LICENSE.txt"),
    ("language-configuration-sv.json", "extension/language-configuration-sv.json"),
    ("language-configuration-vhdl.json", "extension/language-configuration-vhdl.json"),
    ("language-configuration-pipelinec.json", "extension/language-configuration-pipelinec.json"),
    ("language-configuration-pypeline.json", "extension/language-configuration-pypeline.json"),
    ("language-configuration-dslx.json", "extension/language-configuration-dslx.json"),
]
for sub in ("src", "media", "syntaxes", "scripts"):
    sub_dir = ROOT / sub
    if sub_dir.exists():
        for p in sorted(sub_dir.rglob("*")):
            if p.is_file():
                rel = p.relative_to(ROOT).as_posix()
                INCLUDE_FILES.append((rel, f"extension/{rel}"))


def build_content_types(arc_names):
    exts = {"vsixmanifest"}
    overrides = []
    for arc in arc_names:
        suffix = Path(arc).suffix.lstrip(".").lower()
        if suffix:
            exts.add(suffix)
        else:
            overrides.append(f'  <Override PartName="/{arc}" ContentType="text/plain" />')
    lines = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    ]
    for ext in sorted(exts):
        mime = MIME_BY_EXT.get(ext, "application/octet-stream")
        lines.append(f'  <Default Extension="{ext}" ContentType="{mime}" />')
    lines.extend(overrides)
    lines.append("</Types>")
    return "\n".join(lines) + "\n"


CONTENT_TYPES = build_content_types([arc for _, arc in INCLUDE_FILES])

with zipfile.ZipFile(OUT_VSIX, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("[Content_Types].xml", CONTENT_TYPES)
    zf.writestr("extension.vsixmanifest", VSIX_MANIFEST)
    for src_rel, arc_name in INCLUDE_FILES:
        zf.write(ROOT / src_rel, arc_name)

print(f"Built {OUT_VSIX} ({OUT_VSIX.stat().st_size} bytes, {len(INCLUDE_FILES)} files)")
