"""最小 FastAPI 应用（Python provider 夹具）。"""

from fastapi import FastAPI

app = FastAPI()


@app.get("/whoami")
def whoami() -> dict[str, str]:
    return {"service": "python-shop"}
