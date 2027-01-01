# Sample shop demo

On hosted TackUI, select **Try the demo** on the landing page to open
`/demo`. Visitors can explore the sample workspace without signing in,
adding an API key, or connecting a database. On the landing page,
**Try the Mission demo** opens the Mission timeline and approval directly.
The database, knowledge base, and app examples open their corresponding
Chat workflows.
Signed-in users can also open **Try the demo** from their account menu
in Chat or Missions. The same menu links to **TackUI home**. **Back to workspace**
returns signed-in users to the app. Signed-out visitors can select
**Start my workspace** to sign up.

- **Chat** opens with a sales question ready to send and descriptions
  of the available workflows. Each workflow opens a fresh chat with
  its own link and a question ready to send. **Store insights** and **Weekly trends**
  share the data-source chart controls, table, SQL disclosure, and CSV
  download. **Search your documents** answers from a sample shop policy
  and shows the cited excerpt.
- **Research & email** steps through a simulated web search, source review,
  and email draft. The visitor can open the two sample sources and approve
  or cancel the simulated send. **Generate an image** uses a prepared
  product brief and a sample image with the Chat preview and download.
- **Missions** follows a daily store manager. One morning’s activity includes
  a sales recap, a low-stock alert, owner feedback, a restock request, and
  a researched product idea. **Approve** and **Deny** show the outcome of
  the simulated restock request. The timeline shows tomorrow’s check-in.
  **Review again** resets the approval.
- **Agent Builder** lets visitors edit a sample configuration, choose
  a model, and select Apps, knowledge bases, and a data source. For
  signed-in users, **Build your own agent** opens the workspace’s agent form.
- **Catalog** contains six sample shared agents. Category filters narrow
  the listings, and each try link opens its own Chat example or the
  store manager Mission. Visitors can also open the live catalog.

The demo aggregates synthetic weekly sales from `lib/demo/sample-shop.ts`
in the existing `QueryResult` format. The displayed SQL describes that
aggregation over the sample table. Conversations, Builder settings,
and approval decisions live in the open page and reset on reload.
Tool activity and Mission history are simulations. A sample email
approval records a local outcome, and the image preview uses a bundled
asset. Demo workflows make no model, database, web search, email, or
Etsy requests and create no workspace records.
