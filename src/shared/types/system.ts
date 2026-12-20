export type SystemInitInfo = {
  timestamp: string;
  type?: string;
  subtype?: string;
  cwd?: string;
  session_id?: string;
  /** Native startup can precede the desktop Session snapshot. Only valid
   * while this exact Product ID still has no metadata. */
  pendingProductSessionId?: string;
  tools?: string[];
  supportsImageInput?: boolean;
  mcp_servers?: string[];
  model?: string;
  permissionMode?: string;
  slash_commands?: string[];
  apiKeySource?: string;
  claude_code_version?: string;
  output_style?: string;
  agents?: string[];
  skills?: string[];
  plugins?: string[];
  uuid?: string;
};
