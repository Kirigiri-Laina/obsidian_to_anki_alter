"""Run native Anki conversion against a temporary collection over JSON lines."""
import importlib
import json
import sys
import tempfile
import types
from pathlib import Path

sys.path.insert(0, sys.argv[1])
package = types.ModuleType("test_ankiconnect")
package.__path__ = [sys.argv[2]]
sys.modules[package.__name__] = package
Services = importlib.import_module("test_ankiconnect.services").Services
from anki.collection import Collection
from anki.lang import set_lang


# Legacy imports the Qt utility module even for headless operations. Keep the
# collection and compatibility adapter native but leave the GUI unloaded.
package.util = types.ModuleType("test_ankiconnect.util")
sys.modules[package.util.__name__] = package.util
Legacy = importlib.import_module("test_ankiconnect.legacy").Legacy


class Runtime:
    profile_name = "test"
    dispatcher = types.SimpleNamespace(params=lambda name, params: params)

    def invalidate_predictions(self):
        pass

    def token(self, *args):
        return "isolated-test-plan"

    def check_token(self, value, *args):
        assert value == "isolated-test-plan"


with tempfile.TemporaryDirectory(prefix="anki-forward-conversion-") as directory:
    set_lang("en_US")
    col = Collection(str(Path(directory) / "collection.anki2"))
    service = Services(Runtime(), col, "isolated-test-session")
    for name in ["Basic", "Basic (and reversed card)", "Cloze"]:
        model = col.models.by_name(name)
        if name == "Cloze":
            col.models.rename_field(model, model["flds"][0], "Front")
            col.models.rename_field(model, model["flds"][1], "Back")
        col.models.add_field(model, col.models.new_field("Comment"))
        for index, template in enumerate(model["tmpls"]):
            template["name"] = "Cloze question" if name == "Cloze" else ["Forward", "Reverse"][index]
        col.models.save(model)

    def snapshot(id):
        note = col.get_note(id)
        return {
            "noteId": note.id, "modelName": note.note_type()["name"],
            "fields": dict(note.items()), "tags": list(note.tags),
            "cards": [{"cardId": c.id, "ord": c.ord, "deck": col.decks.name(c.did),
                       "state": [c.type, c.queue, c.due, c.ivl, c.factor, c.reps, c.lapses, c.flags],
                       "reviews": col.db.all("select id, ease, ivl from revlog where cid=? order by id", c.id)}
                      for c in sorted(note.cards(), key=lambda c: c.ord)],
        }

    def legacy(action, params):
        if action == "modelNames":
            return [model.name for model in col.models.all_names_and_ids()]
        if action == "findNotes":
            return list(col.find_notes(params["query"]))
        if action == "multi":
            results = []
            for item in params["actions"]:
                try:
                    results.append({"result": legacy(item["action"], item.get("params", {})), "error": None})
                except Exception as error:
                    results.append({"result": None, "error": str(error)})
            return results
        params = {**params}
        if action == "notesInfo":
            params.setdefault("query", None)
        if action == "storeMediaFile" or any(params.get("note", {}).get(k) for k in ("audio", "video", "picture")):
            raise AssertionError("The fixture must not access media outside its temporary directory")
        if action == "deleteNotes":
            assert not params["notes"], "These tests should never request note deletion"
        return Legacy(types.SimpleNamespace(runtime=service.runtime), service).call(action, params)

    def dispatch(request):
        if request["kind"] == "generate":
            notes = []
            for i in range(request["count"]):
                note = col.new_note(col.models.by_name("Basic"))
                note["Front"], note["Comment"], note["Back"] = "Q" + str(i), "comment", "answer"
                note.tags = ["personal", "Obsidian_to_Anki"]
                col.add_note(note, col.decks.id("Default"))
                notes.append(note.id)
            return notes
        if request["kind"] == "rpc":
            return service.execute(request["method"], request["params"])
        if request["kind"] == "legacy":
            return legacy(request["action"], request.get("params", {}))
        if request["kind"] == "snapshot":
            return snapshot(request["id"])
        if request["kind"] == "create":
            model = col.models.by_name(request["model"])
            note = col.new_note(model)
            note["Front"] = request.get("front", "{{c1::old}} {{c2::second}}" if model["type"] == 1 else "old front")
            note["Back"], note["Comment"] = "old back", "old comment"
            note.tags = ["personal", "Obsidian_to_Anki"]
            col.add_note(note, col.decks.id("Default"))
            for card in note.cards():
                card.type, card.queue, card.due = 2, 2, 42
                card.ivl, card.factor, card.reps, card.lapses, card.flags = 37, 2450, 9, 2, 3
                col.update_card(card)
                col.db.execute("insert into revlog(id,cid,usn,ease,ivl,lastIvl,factor,time,type) values(?,?,?,?,?,?,?,?,?)",
                               card.id + 10000000, card.id, -1, 3, 37, 20, 2450, 1000, 1)
            return snapshot(note.id)
        raise ValueError("Unexpected test request")

    try:
        for line in sys.stdin:
            try:
                result = {"result": dispatch(json.loads(line)), "error": None}
            except Exception as error:
                result = {"result": None, "error": str(error)}
            print(json.dumps(result), flush=True)
    finally:
        col.close()
