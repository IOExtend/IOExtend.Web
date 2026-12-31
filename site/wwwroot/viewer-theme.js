// Both viewer templates run in sandboxed frames. Read this setting before their toolbars mount.
export const viewerSettings = `<script>
  if (new URLSearchParams(location.hash.slice(1)).get('ioextendUnknownLengthUnit') === '1')
    document.documentElement.classList.add('ioextend-unknown-length-unit');
</script>`;

export const viewerTheme = `
  :root {
    --panel: #191e27f5;
    --border: #3e4a5d;
    --button: #242e3c;
    --button-hover: #33465b;
    --accent: #146b88;
    --accent-text: #a5f3fc;
    --text: #edf3fa;
    --text-dim: #aebaca;
  }
  .ioviewer-floating { border-radius: 4px; }
  .ioviewer-rail-button, .ioviewer-tool { border-radius: 3px; }
  .ioviewer-rail-button.active, .ioviewer-tool.active {
    box-shadow: inset 0 -2px #08465b;
  }
  .ioextend-unknown-length-unit .ioviewer-toolbar-group:has(button[data-tool="distance"]) { display: none; }
  /* Reduce wrapping on short phone-sized frames without shrinking the buttons. */
  @media (max-width: 599px) and (max-height: 400px) {
    .ioviewer-toolbar {
      flex-wrap: wrap;
      justify-content: center;
      row-gap: 4px;
      width: max-content;
      max-width: calc(100% - 24px);
      padding-block: 4px;
    }
    .ioviewer-toolbar-group { padding-inline: 3px; }
    .ioviewer-toolbar-label { display: none; }
  }
`;
