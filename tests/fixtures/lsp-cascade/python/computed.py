import importlib

target = "lone"
module = importlib.import_module(target)
value = module.lonely(1)
