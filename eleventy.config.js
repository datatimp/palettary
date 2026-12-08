// Eleventy builds the site into _site/, which is what gets published.
// The pages (index.html, qr.html, ...) stay at the repo root and share
// _includes/base.njk for the head, header, menu and footer.
module.exports = function (eleventyConfig) {
  // Copied as-is, at the same paths, so every existing src/... link keeps working.
  eleventyConfig.addPassthroughCopy("src");
  eleventyConfig.addPassthroughCopy("CNAME");

  // Not pages: Eleventy would otherwise turn these Markdown files into pages.
  eleventyConfig.ignores.add("README.md");
  eleventyConfig.ignores.add("src/**");
  eleventyConfig.ignores.add("temp/**");

  return {
    // .html pages may use the same template tags as the layout.
    htmlTemplateEngine: "njk",
    dir: {
      input: ".",
      output: "_site",
      includes: "_includes",
    },
  };
};
