from unittest.mock import MagicMock

from src.services.prediction_service import PredictionService


def _svc():
    return PredictionService.__new__(PredictionService)


def _o(i, users, points):
    return {"id": i, "title": i, "total_users": users, "total_points": points}


CFG = {"bet_strategy": "VALUE", "bet_percentage": 5, "bet_max_points": 5000, "bet_percentage_gap": 20}


def test_skips_cheap_favourite():
    # 80% of voters and 90% of points on A: A pays 1.11x, B pays 10x but has ~20% chance -> B has value
    chosen, diag = _svc()._choose_outcome([_o("A", 80, 9000), _o("B", 20, 1000)], CFG)
    assert chosen["id"] == "B" and diag["edge"] > 0.1


def test_no_edge_no_bet():
    chosen, _ = _svc()._choose_outcome([_o("A", 50, 5000), _o("B", 50, 5000)], CFG)
    assert chosen is None


def test_needs_enough_voters():
    chosen, _ = _svc()._choose_outcome([_o("A", 3, 100), _o("B", 2, 9000)], CFG)
    assert chosen is None


def test_stake_follows_edge_and_respects_max():
    svc = _svc()
    _, small = svc._choose_outcome([_o("A", 55, 6000), _o("B", 45, 4000)], CFG)
    _, big = svc._choose_outcome([_o("A", 80, 9000), _o("B", 20, 1000)], CFG)
    assert big is not None
    big_amount = svc._calc_amount(100_000, CFG, big)
    assert 10 <= big_amount <= 5000
    if small:
        assert svc._calc_amount(100_000, CFG, small) <= big_amount


def test_other_strategies_unchanged():
    cfg = {**CFG, "bet_strategy": "MOST_VOTED"}
    chosen, diag = _svc()._choose_outcome([_o("A", 80, 9000), _o("B", 20, 1000)], cfg)
    assert chosen["id"] == "A" and diag is None
    assert _svc()._calc_amount(10_000, cfg) == 500
