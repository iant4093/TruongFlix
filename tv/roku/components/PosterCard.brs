sub init()
    m.name = m.top.findNode("name")
    m.kind = m.top.findNode("type")
    m.listed = m.top.findNode("listed")
    m.image = m.top.findNode("image")
    m.outline = m.top.findNode("outline")
    m.track = m.top.findNode("track")
    m.elapsed = m.top.findNode("elapsed")
end sub

sub paintCard()
    item = m.top.itemContent
    if item = invalid then return
    w = 152
    h = 222
    if item.hasField("tileWidth")
        w = item.tileWidth
        h = item.tileHeight
    end if
    m.outline.width = w
    m.outline.height = h
    m.top.findNode("panel").width = w-8
    m.top.findNode("panel").height = h-8
    m.track.width = w-8
    m.track.translation = [0,h-14]
    m.elapsed.translation = [0,h-14]
    m.kind.visible = w >= 130
    m.kind.width = w-28
    m.kind.translation = [10,10]
    m.name.translation = [10,42]
    m.name.width = w-28
    m.name.height = h-60
    m.name.maxLines = 4
    m.image.width = w-8
    if w < 130
        m.name.translation = [9,10]
        m.name.height = h-28
    end if
    if w > 600
        m.image.width = int((h-8)*0.7)
        m.name.translation = [100,int(h/2)-18]
        m.name.maxLines = 1
        m.name.width = 525
        m.name.height = 28
        m.kind.width = w-680
        m.kind.translation = [645,int(h/2)-18]
    end if
    m.image.height = h-8
    m.image.loadHeight = h-8
    m.image.loadWidth = m.image.width
    m.name.text = item.title
    m.kind.text = item.shortDescriptionLine1
    m.image.uri = item.hdPosterUrl
    m.listed.translation = [w-49,2]
    m.listed.visible = item.hasField("listed") and item.listed = true
    m.elapsed.width = item.progressWidth
    m.track.visible = item.progressWidth > 0
    paintFocus()
end sub

sub paintFocus()
    m.outline.visible = m.top.gridHasFocus and m.top.itemHasFocus
end sub
