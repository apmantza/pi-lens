defmodule Smoke.MixProject do
  use Mix.Project

  def project do
    [app: :smoke, version: "0.1.0", elixir: "~> 1.14", deps: deps()]
  end

  defp deps, do: [{:credo, "1.7.12", only: [:dev, :test], runtime: false}]
end
