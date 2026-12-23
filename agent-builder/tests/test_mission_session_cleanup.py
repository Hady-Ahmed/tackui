from time import time
from uuid import uuid4

from agno.run.agent import RunOutput
from agno.session.agent import AgentSession

from platform_test_helpers import admin_headers, mint_token, user_headers


def test_mission_cleanup_deletes_only_the_matching_session_and_its_runs(app, client):
    db = app.state.agent_os.db
    mission_id, thread_id = str(uuid4()), str(uuid4())
    other_mission_thread, chat_thread = str(uuid4()), str(uuid4())
    owner = "test-user"

    def seed(session_id, agent_id):
        db.upsert_session(AgentSession(
            session_id=session_id,
            agent_id=agent_id,
            user_id=owner,
            created_at=int(time()),
        ))
        run = RunOutput(run_id=str(uuid4()), session_id=session_id, agent_id=agent_id)
        db.upsert_run(run, session_id, user_id=owner)
        return run.run_id

    target_run = seed(thread_id, f"mission-{mission_id}")
    target_followup = RunOutput(run_id=str(uuid4()), session_id=thread_id, agent_id=f"mission-{mission_id}")
    db.upsert_run(target_followup, thread_id, user_id=owner)
    other_run = seed(other_mission_thread, f"mission-{uuid4()}")
    chat_run = seed(chat_thread, "saved-agent")
    path = f"/platform/missions/{mission_id}/sessions"
    headers = admin_headers()

    # A normal user and even the Mission's run token cannot delete sessions.
    assert client.delete(f"{path}/{thread_id}", headers=user_headers(sub=owner)).status_code == 403
    token = mint_token(["app:mission"], sub=owner, claims={"mission_id": mission_id, "thread_id": thread_id})
    assert client.delete(f"{path}/{thread_id}", headers={"Authorization": f"Bearer {token}"}).status_code == 403
    assert db.get_run(target_run) is not None

    for session_id in (other_mission_thread, chat_thread, thread_id, thread_id):
        response = client.delete(f"{path}/{session_id}", headers=headers)
        assert response.status_code == 200, response.text
        assert response.json() == {"ok": True}

    assert db.get_session(thread_id) is None
    assert db.get_run(target_run) is None
    assert db.get_run(target_followup.run_id) is None
    assert db.get_session(other_mission_thread) is not None
    assert db.get_run(other_run) is not None
    assert db.get_session(chat_thread) is not None
    assert db.get_run(chat_run) is not None
