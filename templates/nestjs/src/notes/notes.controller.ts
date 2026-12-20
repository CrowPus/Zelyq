import { Body, Controller, Get, NotFoundException, Param, Post } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { parse } from "../validation.js";
import { NotesService } from "./notes.service.js";

const newNote = z.object({ body: z.string().trim().min(1).max(2000) }).strict();
const noteId = z.uuid();

@ApiTags("notes")
@Controller("notes")
export class NotesController {
  constructor(private readonly notes: NotesService) {}

  @Post()
  async create(@Body() body: unknown) {
    const input = parse(newNote, body);
    return { note: await this.notes.create(input.body) };
  }

  @Get()
  async list() {
    return { notes: await this.notes.list() };
  }

  @Get(":id")
  async find(@Param("id") id: string) {
    const note = await this.notes.find(parse(noteId, id, "id"));
    if (!note) throw new NotFoundException("No such note.");
    return { note };
  }
}
