/**
 * GET  /api/projects        — 列出所有项目
 * POST /api/projects        — 创建新项目 { name }
 */

import type { IncomingMessage, ServerResponse } from "http";
import { listProjects, createProject } from "../session/manager.js";
import { readBody, json, err } from "../utils/http.js";

export async function handleProjects(req: IncomingMessage, res: ServerResponse) {
  if (req.method === "GET") {
    const projects = await listProjects();
    return json(res, projects);
  }

  if (req.method === "POST") {
    const body = await readBody(req);
    const { name } = JSON.parse(body);
    if (!name?.trim()) return err(res, 400, "name is required");
    const project = await createProject(name.trim());
    return json(res, project, 201);
  }

  err(res, 405, "Method Not Allowed");
}
