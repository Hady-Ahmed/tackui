# Data sources

Data sources are saved workspace database connections that builder agents can read in Chat. Workspace owners and admins manage connections. An agent author chooses which sources the agent uses. Workspace members who run that agent query under the database identity saved on each attached source.

## Connect a database

1. Open **Workspace data** in the sidebar and select **Data sources**, or use the **Data sources** section of the agent builder.
2. Select **Add data source** and enter a name that helps agent authors recognize the data.
3. Choose an engine and enter the connection settings. Ask the database owner for a dedicated read-only identity with access to the data the whole workspace may use.
4. Select **Test connection** to check access from AgentOS. The result shows a sample of discovered objects when available. When the login connects and finds no readable objects, Data sources shows a grants warning after saving.
5. Select **Save data source**, open the agent builder, and select the source under **Data sources**. Save the agent. Up to five sources can be attached.

| Engine | Connection settings |
| --- | --- |
| PostgreSQL | Host, port, database, username, and password. Tables, views, and materialized views are discovered using the login's effective grants. |
| MySQL | Host, port, database, username, and password. Discovery is scoped to the chosen database. |
| SQL Server | Host, port, database, SQL login, and password. Use a direct TCP endpoint. Routing endpoints that ask the driver to reconnect to a different destination are refused. |
| Snowflake | Organization-account identifier, database, warehouse, service username, unencrypted private key in PEM format, and optionally a role. Configure the matching public key on the Snowflake user before connecting. |

The hosted homepage shows the same engine names above the sample sales chart
link. Its logos are bundled from [Devicon 2.18.0](https://github.com/devicons/devicon)
and [Lobe Icons 1.107.0](https://github.com/lobehub/lobe-icons). The MIT notices
are in `components/database-logos/DEVICON-LICENSE.txt` and
`components/provider-logos/LICENSE.txt`.

Permissions on tables, views, columns, and materialized views are configured on the database. For example, grant a reporting account read access to the relevant production views. The same access applies to each workspace member who uses the source through the agent. Query results can appear in agent responses, tool details, and saved conversation history.

**Edit** a source to retest settings or rotate its credential. A blank credential preserves the saved value when the settings are unchanged. Saving rechecks the connection. Removing a source invalidates future runs for agents still attached to it. An author can detach it in the builder and save the agent. Catalog publication keeps workspace connections private to the original agent.

## Add a source guide

After saving a connection, select **Add guide** beside the source. Fill in any sections that help agents choose, query, or interpret its data.

- **When to use it** describes the questions the source can answer, such as daily production totals by well or field.
- **Important tables and views** lists the main objects by their schema-qualified names. Include the grain or join keys where they matter.
- **Definitions and caveats** records units, business definitions, refresh timing, and gaps. For example, today's volumes may be provisional and gas volumes may be reported in Mcf.

Workspace members can read the guide. Keep connection credentials out of it. Select **Edit guide** to update it even when the database is offline. Clear all three fields and save to remove it. Closing the guide editor returns keyboard focus to **Add guide** or **Edit guide** on that source. Agent authors can open **Preview guide** beside a source in the builder before attaching it. Each chat run receives the latest saved guide for every attached source before the model chooses a tool. Editing a guide takes effect on the next run without resaving the agent.

## Chart results in Chat

Ask an attached agent “Show me a table and a bar chart.” If the agent has several possible datasets, name the relation and measures you want. Ask for a line chart to show a trend. The chart and its table appear together in the conversation. Categories follow the query's row order, and missing values leave gaps in a series.

Hover over the plot to see row values. Drag a box over the plot to zoom into the selected rows and Y-axis values. A horizontal or vertical drag zooms that axis only. Once zoomed in, drag or use the arrow keys on the focused plot to pan. Choose **Select zoom range** in the toolbar to draw another box. The scroll wheel, pinch gesture, and **Zoom in** and **Zoom out** controls zoom both axes. **Reset view** restores the full plot. Select a series in the legend to show or hide it while keeping the current view.

**Download PNG** saves the current view and visible series. **Download CSV** uses the table's column names and exports every kept row and column in query order, including rows outside the current view and columns for hidden series. Text that spreadsheets could interpret as a formula is exported as literal text.

Open **Query details** and select **Copy SQL** to run the SELECT in a SQL client using your own database access. The statement includes the filters, sorting, and requested row limit. A result that reached TackUI’s size limit can return more rows when run directly. For SQL over 16 KB, select **Download SQL** to get the complete statement as a `.sql` file. A quick query’s SQL download is available for 24 hours. A saved result’s SQL download expires at the card’s **Expires** time. A successful rerun replaces the file and gives it the refreshed result’s expiration time.

### Request a larger result

Ask “Show me 500 rows in one table and a bar chart, and let me download the CSV.” For explicit requests for 101–500 rows, the agent can save one query result. The table shows 50 rows per page, the chart uses all the selected series values, and **Download CSV** includes all the saved rows. A request that only gives a row count gets a bar chart when the result contains a suitable category and measure. Paging and downloading use the saved result. The card shows when the query last finished and when the result expires, 24 hours after the rows were saved. **Rerun query** becomes available once TackUI saves the original query in the conversation. Select it to apply that query to the current source data. An active result stays visible until the rerun succeeds. The source must still be attached to the agent, and a successful rerun refreshes the same card for another 24 hours.

Use the result card for the current **Last run** and **Expires** times. When you reopen an expired result, the card shows **Last run** and **Expired** for the latest successful run. The chart, table, and downloads become available again after a successful rerun. Results cleaned up before timestamp history was introduced show the rerun action until a new run supplies the timestamps.

Quick queries still default to 25 rows and are capped at 100 rows or 40,000 serialized row bytes. Larger results are capped at 500 rows and 256,000 serialized row bytes. When the result is truncated, the card shows how many rows it kept and whether more rows matched the requested row limit or the next row would have exceeded the size limit. The chart, table, and CSV use those same kept rows.

## Runtime and storage

- The `data_sources` store is scoped to `org_id`. Credentials use the application's encryption-at-rest mechanism and are write-only in the API. Members receive source names, engine labels, and any guides. Management responses also contain connection settings.
- Builder-agent rows hold source IDs in `agents.data_source_ids`. Create and update validate them against the active workspace. Catalog recipes and AgentOS component definitions carry no source connection details.
- The run gate resolves current workspace credentials and signs a short-lived grant for the authenticated runner and AgentOS component. The registry strips browser-supplied grants. The AgentOS data-source endpoint verifies the grant before attaching tools, and the reserved grant is excluded from AG-UI output and history. If TackUI and AgentOS deploy separately, deploy the AgentOS endpoint before enabling workspace setup.
- Guide text travels in an optional claim keyed by attached source IDs. AgentOS builds model context from that text and the source names and IDs. Database grants continue to govern access. Older AgentOS versions that support data sources ignore the optional guide claim until upgraded.
- AgentOS exposes `list_data_relations`, `describe_data_relation`, and `query_data_source`. It compiles structured filters, joins, aggregates, and sorting into parameterized reads through SQLAlchemy. Reads have connection and query timeouts and enforce row and result-size bounds. AgentOS compiles the same SELECT for copying with the requested limit, leaving out the extra row used to detect truncation. The copyable statement adds no source calls and is included when it fits in 16,000 UTF-8 bytes.
- Oversized SQL is stored in AgentOS Postgres. A quick-query file gets its own 24-hour expiration. A saved result and its SQL file are saved and retired in the same transaction and share an expiration timestamp. The tool response carries a download ID, and the download reads only the SQL file scoped to the original user, workspace, and conversation. SQL storage has per-user, workspace, and global limits on file counts and bytes. New SQL writes prune expired files.
- `query_data_source` accepts an optional bar or line specification with a title and select-list indices. AgentOS resolves the indices against that read's columns, checks the category and numeric series against the returned rows, and sends the validated column references beside those rows in one tool result. If the result cannot be charted, Chat keeps the table and explains why. Successful charts render from the same payload on live runs and history replay.
- `save_data_source_result` stores rows once in AgentOS Postgres and returns a reference and chart metadata through AG-UI. The model and chat history receive the reference. The browser fetches a page only when its card is near the viewport and requests the chart columns with the first page. Snapshot reads are bound to the original user, workspace, and conversation. New snapshot reservations prune expired rows.
- Each saved result has one timestamp record, updated in the same AgentOS transaction as the new snapshot. When the rows expire, the read endpoint can return the two timestamps for the owning conversation. TackUI verifies that the conversation still exists and belongs to the caller before returning those timestamps.
- AgentOS admits larger queries before opening a source connection. The shared database enforces one larger result attempt per run and per-minute caps of three per user, 15 per workspace, and 60 globally. At most one per user, three per workspace, and eight globally may be in flight. Retained results are capped at 30 per user, 200 per workspace, and 2,000 globally. Database connection and query timeouts still apply.
- In hosted deployments, PostgreSQL, MySQL, and SQL Server must resolve to public addresses and present a trusted TLS certificate. TackUI validates the submitted endpoint, and AgentOS resolves and pins the address at the database socket. Snowflake derives its endpoint from the account identifier. On self-hosted deployments, set `ALLOW_PRIVATE_ENDPOINTS=true` on both services to intentionally permit private sources. Use a trusted certificate where possible. The toggle in the form applies to self-host deployments with that opt-in.
- PostgreSQL connections verify the server certificate and hostname using a CA bundle. Set `SSL_CERT_FILE` on AgentOS to a trusted PEM bundle when the database uses a private certificate authority.

## Routes and verification

- `GET /api/data-sources` lists workspace connections.
- `POST /api/data-sources` and `POST /api/data-sources/test` validate and test a draft for a workspace admin. Only the create route saves it.
- `PATCH /api/data-sources/[id]` and `DELETE /api/data-sources/[id]` update or remove a workspace connection for an admin.
- `PATCH /api/data-sources/[id]/guide` replaces or clears a source guide for an admin without probing the connection.
- `GET /api/data-sources/results/[id]` reads an authorized saved result page or downloads its CSV. Page and export requests have separate per-user rate limits.
- `GET /api/data-sources/sql/[id]` downloads the stored SQL statement for the authenticated conversation. SQL and CSV downloads share the per-user export limit.
- `GET /api/data-sources/results/[id]/rerun` confirms that the original tool call is saved in the caller's conversation. The card checks after the reply finishes, using the result read limit. This check makes no data source requests.
- `POST /api/data-sources/results/[id]/rerun` resolves the query from the original tool call in the owner's saved conversation and checks the agent's current source attachment. It submits the same structured query and chart specification to AgentOS under the same larger-query limits. The result card keeps its reference when its data is refreshed.
- `POST /platform/data-source-results/[id]` is the AgentOS service-only saved-result read endpoint.
- `POST /platform/data-source-results/[id]/rerun` is the service-only rerun endpoint.
- `POST /platform/data-source-sql/[id]` is the service-only SQL download endpoint.
- `POST /platform/data-sources/test` is the AgentOS service-only probe. The same connection adapter is used for the probe and chat tools.

For each engine, check a real connection with a read-only login that has one readable table, one readable view, and one withheld relation. Verify discovery, describe, a grouped query, and removal or credential rotation. Use a reporting copy or synthetic data for this check.

For the larger-result flow, use a source with at least 500 synthetic rows and ask for 500 rows, a table, a bar chart, and a CSV. Verify that one card shows ten pages, the chart covers all rows, and the CSV includes every saved row in order. Reopen the conversation and verify that paging works without querying the source again.
