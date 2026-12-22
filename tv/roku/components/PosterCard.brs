sub init()
    m.name = m.top.findNode("name")
    m.kind = m.top.findNode("type")
    m.image = m.top.findNode("image")
    m.outline = m.top.findNode("outline")
    m.track = m.top.findNode("track")
    m.elapsed = m.top.findNode("elapsed")
end sub

sub paintCard()
    item = m.top.itemContent
    if item = invalid then return
    m.name.text = item.title
    m.kind.text = item.shortDescriptionLine1
    m.image.uri = item.hdPosterUrl
    m.elapsed.width = item.progressWidth
    m.track.visible = item.progressWidth > 0
    paintFocus()
end sub

sub paintFocus()
    m.outline.visible = m.top.gridHasFocus and m.top.itemHasFocus
end sub
