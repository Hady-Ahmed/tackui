from uuid import UUID, uuid4

from fastapi import FastAPI, HTTPException

from data_sources.connections import AttachedSource
from data_sources.results import DataSourceResults, ResultScope
from data_sources.toolkit import ChartSpec, QueryError, SavedQuerySpec, SavedResultLimited, SavedResultRun, save_query_result


class RerunRequest(ResultScope):
    source: AttachedSource
    query: SavedQuerySpec
    chart: ChartSpec | None = None


def attach_data_source_rerun_route(app: FastAPI, store: DataSourceResults):
    @app.post("/platform/data-source-results/{card_id}/rerun")
    def rerun(card_id: UUID, request: RerunRequest):
        scope = ResultScope(org_id=request.org_id, user_id=request.user_id, thread_id=request.thread_id)
        try:
            # A repeated click or network retry can use the result already saved for this card.
            current = store.reference(card_id, scope)
            if current:
                return current
            run = SavedResultRun(store, scope, f"rerun-{uuid4().hex}")
            return save_query_result(run, request.source, request.query, request.chart, card_id)
        except SavedResultLimited:
            raise HTTPException(status_code=429, detail="Larger queries are temporarily limited.") from None
        except QueryError:
            raise HTTPException(status_code=422, detail="The saved query could not run.") from None
        except Exception:
            raise HTTPException(status_code=502, detail="The saved query could not run.") from None
