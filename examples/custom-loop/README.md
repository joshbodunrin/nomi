# Your own agent loop example

A hand-written loop on the Anthropic API: the model asks for the `lookup_order` tool, the tool runs, and the model answers. nomi's helpers wrap the model calls and the tool call. The order data is made up.

## Run it

1. Start nomi (see [get started](../../docs/getting-started.md)):

   ```sh
   nomi init
   nomi configure -mode sdk -source my-agent -receiver-listen 127.0.0.1:4320
   nomi start
   ```

2. In another terminal, from this folder:

   ```sh
   python3 -m venv .venv
   .venv/bin/pip install -r requirements.txt
   cp .env.example .env
   ```

   Fill in `.env`: your Anthropic API key in `ANTHROPIC_API_KEY`, and for nomi `NOMI_ENABLED=1`,
   `NOMI_ENDPOINT=http://127.0.0.1:4320` and `NOMI_TOKEN_FILE` set to the full path of
   `write-token` in your nomi home (`~/.nomi/write-token` by default).

3. Run it, then open the run in the viewer (`nomi browser -home "$HOME/.nomi"`):

   ```sh
   .venv/bin/python agent.py
   ```

`requirements.txt` installs `nomi-sdk` from the release's wheel, by its address (it is
not on the Python package index). The wheel in the download is the same file.

## What you should see

One run named `answer_customer` in the `nomi-examples` project, agent `custom-loop`, with two model calls, the `lookup_order` tool call with its arguments and result, and an `answered` decision.

Guide: [Your own agent loop](../../docs/guides/custom-loop.md).
