declare module "claude-code" {
  interface PluginState {
    caret: {
      band: { session: string; url: string; owner: string; rexCue: "flag" | "row" | null } | null;
    };
  }
}
