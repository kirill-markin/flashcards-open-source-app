// The largest structured tool input has 100 tag elements and three argument keys.
export const MAX_MCP_TOOL_INPUT_ELEMENTS = 128;

// Bulk SQL authoring travels as text; allow 1 MiB while bounding non-tool messages too.
export const MAX_MCP_REQUEST_BODY_BYTES = 1024 * 1024;

/**
 * Decoded-byte ceiling of `card_images` action=upload. Its base64 (4/3 of this) plus the JSON-RPC
 * envelope stays inside MAX_MCP_REQUEST_BODY_BYTES, so images never raise the body limit; larger
 * files are exported smaller by the caller. The ingestion's own 4 MB ceiling stays the outer bound.
 */
export const MAX_MCP_CARD_IMAGE_UPLOAD_BYTES = 512 * 1024;
