sub init()
    m.outline = m.top.findNode("outline")
    m.art = m.top.findNode("art")
    m.tile = m.top.findNode("tile")
    m.fallback = m.top.findNode("fallback")
    m.name = m.top.findNode("title")
    m.meta = m.top.findNode("meta")
    m.track = m.top.findNode("track")
    m.resume = m.top.findNode("resume")
    m.listed = m.top.findNode("listed")
    m.elapsed = m.top.findNode("elapsed")
end sub

sub paint()
    item = m.top.entry
    if item = invalid then return
    width = 208
    height = 117
    if item.portrait
        width = 144
        height = 196
    end if
    m.outline.width = width + 8
    m.outline.height = height + 8
    m.tile.width = width
    m.tile.height = height
    m.fallback.width = width-18
    m.fallback.height = height-10
    m.fallback.text = item.title
    m.listed.translation = [width-41,2]
    m.listed.visible = item.listed = true and item.resume <> true
    m.name.visible = not item.portrait
    m.meta.visible = not item.portrait
    m.name.text = item.title
    m.name.width = width
    m.meta.text = item.meta
    m.meta.width = width
    m.art.width = width
    m.art.height = height
    m.art.loadWidth = width
    m.art.loadHeight = height
    if m.art.uri <> item.uri then m.art.uri = item.uri
    m.resume.visible = item.resume = true and not item.portrait
    m.track.visible = item.progress > 0
    m.track.translation = [0,height-5]
    m.track.width = width
    m.elapsed.translation = [0,height-5]
    m.elapsed.width = int(width*item.progress)
    highlight()
end sub

sub highlight()
    m.outline.visible = m.top.selected
end sub
