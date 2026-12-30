defmodule Smoke.MixProject do
  use Mix.Project

  def project do
    # bad.ex sits at the root, and mix compiles only the listed paths (#6735).
    [app: :smoke, version: "0.1.0", elixir: "~> 1.14", deps: [], elixirc_paths: ["."]]
  end
end
