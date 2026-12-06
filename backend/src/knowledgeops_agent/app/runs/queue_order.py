"""显式恢复的领取顺序随安全等待及投递代次接续。"""

from sqlalchemy import case

GUIDED_RESUME_GENERATION = "guided_resume_generation"
COLLECTIVE_RESUME_GENERATION = "collective_resume_generation"
ORDINARY_QUEUE_PRIORITY = 2
_RESUME_MARKERS = (GUIDED_RESUME_GENERATION, COLLECTIVE_RESUME_GENERATION)


def queue_priority(run):
    return case(
        (run.outcome[GUIDED_RESUME_GENERATION].as_integer() == run.generation, 0),
        (run.outcome[COLLECTIVE_RESUME_GENERATION].as_integer() == run.generation, 1),
        else_=ORDINARY_QUEUE_PRIORITY,
    )


def resume_markers(run):
    return {key: run.generation for key in _RESUME_MARKERS if run.outcome.get(key) == run.generation}


def advance_wait_generation(run):
    markers = resume_markers(run)
    run.generation += 1
    if markers:
        run.outcome = {**run.outcome, **dict.fromkeys(markers, run.generation)}
