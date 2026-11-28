import json

from src.models.reward_campaign import _reward_image
from src.utils.json_utils import json_load, quarantine_file


DEFAULTS = {"language": "", "connection_quality": 1}


def test_truncated_settings_kept_as_bad_and_defaults_used(tmp_path):
    f = tmp_path / "settings.json"
    f.write_text('{"language": "Deutsch", "conn')
    assert json_load(f, DEFAULTS) == DEFAULTS
    assert (tmp_path / "settings.json.bad").read_text().startswith('{"language": "Deutsch"')
    assert not f.exists()


def test_non_object_and_bad_utf8_fall_back(tmp_path):
    f = tmp_path / "settings.json"
    f.write_text("[]")
    assert json_load(f, DEFAULTS) == DEFAULTS
    f.write_bytes(b'{"language": "\xff"}')
    assert json_load(f, DEFAULTS) == DEFAULTS
    assert (tmp_path / "settings.json.bad").exists() and (tmp_path / "settings.json.bad.1").exists()


def test_good_file_still_loads(tmp_path):
    f = tmp_path / "settings.json"
    f.write_text(json.dumps({"language": "Deutsch", "connection_quality": 3}))
    assert json_load(f, DEFAULTS) == {"language": "Deutsch", "connection_quality": 3}


def test_quarantine_numbers_existing(tmp_path):
    for _ in range(3):
        (tmp_path / "x.json").write_text("x")
        quarantine_file(tmp_path / "x.json")
    assert sorted(p.name for p in tmp_path.iterdir()) == ["x.json.bad", "x.json.bad.1", "x.json.bad.2"]


def test_reward_image_skips_placeholder_and_falls_back():
    placeholder = {"image1xURL": "https://static-cdn.jtvnw.net/twitch-quests-assets/REWARD/default.png"}
    camp = {"image": {"image1xURL": "https://x/campaign.png"}}
    assert _reward_image({"thumbnailImage": {"image1xURL": "https://x/t.png"}}, camp) == "https://x/t.png"
    assert _reward_image({"thumbnailImage": placeholder, "bannerImage": {"image1xURL": "https://x/b.png"}}, camp) == "https://x/b.png"
    assert _reward_image({"thumbnailImage": placeholder, "bannerImage": {"image1xURL": " "}}, camp) == "https://x/campaign.png"
    assert _reward_image({"thumbnailImage": "bad", "bannerImage": None}, {"image": 5}) is None
