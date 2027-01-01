# Chat attachments

The composer opens the file picker directly. Picking, dropping, or pasting a
file creates a browser-local preview. **Send** starts a single bounded upload
request for the batch. If it takes 300 ms, the composer shows the file count
and offers **Cancel**. The draft stays available on upload failure or
cancellation. After upload the user message carries authenticated attachment
references. If the agent rejects the send before its run starts, the app keeps
the draft and skips saving that message to chat history. A file can be sent on
its own. File-only messages show the attachments directly. Copy is available
for a message that includes text. On a phone, swipe the attachment row to see
the rest of the queued files.

Once a run starts, the accepted message and its attachments stay in the
conversation. When the model provider rejects the saved key before replying, use API keys
& tokens to replace the key, then retry the existing message.

When a missing key or connection blocks a send, following a Chat setup action
temporarily saves the draft text and selected files in the browser. **Back to
conversation** restores them in that tab. The saved draft expires after 24 hours.

## Configuration

Chat attachments use the existing private `STORAGE_*` configuration. The app
can run without a bucket. The picker reads its effective policy from the
server for the selected agent.

| Variable | Default |
| --- | --- |
| `CHAT_ATTACHMENTS_ALLOWED_TYPES` | `jpeg,png,webp,txt,pdf` |
| `CHAT_ATTACHMENTS_MAX_FILES` | 3 per message |
| `CHAT_ATTACHMENTS_MAX_FILE_MB` | 5 MiB |
| `CHAT_ATTACHMENTS_MAX_TOTAL_MB` | 10 MiB per message |
| `CHAT_ATTACHMENTS_IMAGE_AGENT_IDS` | No additional image-capable agents selected |

The allowlist accepts the format names above or their exact MIME types. An
empty allowlist disables attachments. Builder agents with recognized vision
models accept images. To enable image input for another AG-UI agent, set its
ID in the comma-separated list. Self-hosts can use `*` if all their agents
support AG-UI image input. In Direct chat, choose a personal vision model
to send images. Personal text models can receive supported documents. The
hosted service caps operator settings at 5 files,
10 MiB per file, and 20 MiB per message. Self-hosts can set up to 10 files,
25 MiB per file, and 50 MiB per message.

TXT is valid UTF-8 up to 64 KiB. PDFs must be unencrypted, contain selectable
text, have at most 20 pages, and extract at most 64 KiB of text. The Linux
runtime uses Poppler with limits on CPU, memory, elapsed time, and output.
The container includes `pdfinfo`, `pdftotext`, and `prlimit`. Native installs
need these tools in `/usr/bin` to offer PDFs. Raster images are decoded with a
pixel cap and re-encoded before storage.

## Storage and access

The upload route checks account, workspace, thread scope, file count, file
type, total bytes, and processing limits. It limits uploads per user and
workspace, with a shared concurrency cap. Hosted workspaces have 1 GiB of
attachment storage. Chat transport accepts this app's attachment references
and checks ownership, thread, message, agent, and effective file limits
before forwarding the latest message. TXT and PDF contents reach the agent
as text. Vision-capable agents receive the latest message's images. Older
attachments stay visible in chat and are summarized by filename for later
agent runs.

Private objects live under `chat-attachments/` in the configured bucket.
History stores file references. Tap or click an image to open its preview,
then use **Download image** to save it. TXT and PDF links download directly.
The application checks access on every preview and download.

Every staged file has a 24-hour expiration before the bucket write starts.
Saving the run commits its attachment references and removes their expiration
in the same transaction. Successful uploads whose message fails to save keep
their expiry. Deleting a chat marks its files due for removal. The web server
sweeps expired objects at startup and every five minutes. It retains failed
deletion records so a later sweep can retry them.

## Generated images

Images produced by the GPT Image toolkit or by a configured image-output
model appear in the reply. Select an image to preview it at full size and
download it. You can reopen the conversation to view the same images.
Generated images use the same private storage and cleanup as uploads.
Direct-chat files belong to the conversation's account across workspaces.

AgentOS forwards completed JPEG, PNG, and WebP bytes from models and tools.
Chat accepts up to four images, 10 MiB per image and 20 MiB per turn.
It checks and re-encodes the image before saving it. The browser receives an
authenticated file reference, and the chat stream and history store that
reference. An unsupported format or failed storage write shows a message
in the reply. To use a generated image as input, download it and attach it
to a message with a model that accepts images.

Custom AG-UI backends can send a `CUSTOM` event named
`tackui.generated_image_bytes` with `value` containing `mime` and `data`.
Use the image's MIME type and standard Base64 bytes without a data URL
prefix. Send the event before `RUN_FINISHED` to show the image in Chat.
